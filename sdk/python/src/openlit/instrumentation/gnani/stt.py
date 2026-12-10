"""Instrument the Prisma REST, realtime and batch clients."""

from contextvars import ContextVar
from functools import partial
from weakref import WeakKeyDictionary

from opentelemetry.instrumentation.utils import suppress_http_instrumentation

from openlit._config import OpenlitConfig
from openlit.semcov import SemanticConvention as S
from ._span import SpeechSpan

_BATCH_ACTIVE = ContextVar("openlit_gnani_batch_active", default=False)
_DEFAULT_MODEL = "prisma-v2.5"


def register(patch, tracer, version):
    """Install hooks only on the published Gnani client, never on global transports."""
    speech = partial(
        SpeechSpan, tracer, version, S.GEN_AI_OPERATION_TYPE_SPEECH_TO_TEXT
    )
    sessions = WeakKeyDictionary()

    def rest(wrapped, client, args, kwargs):
        language_position = 2 if wrapped.__name__ == "transcribe_bytes" else 1
        language = kwargs.get(
            "language_code",
            args[language_position] if len(args) > language_position else "en-IN",
        )
        state = speech(kwargs.get("model") or _DEFAULT_MODEL, "rest", client.base_url)
        state.put(S.GEN_AI_REQUEST_AUDIO_LANGUAGE, language)
        try:
            with state.active():
                response = wrapped(*args, **kwargs)
            if isinstance(response, dict):
                state.put(S.GEN_AI_RESPONSE_ID, response.get("request_id"))
                state.put(S.GEN_AI_RESPONSE_MODEL, response.get("model"))
                state.text(
                    S.GEN_AI_OUTPUT_MESSAGES, "assistant", response.get("transcript")
                )
            return response
        except BaseException as exc:
            state.finish(error=exc)
            raise
        finally:
            state.finish()

    async def connect(wrapped, client, args, kwargs):
        if client in sessions:
            return await wrapped(*args, **kwargs)
        state = speech(client.model or _DEFAULT_MODEL, "websocket", client._ws_url)
        state.put(S.GEN_AI_REQUEST_AUDIO_LANGUAGE, client.language_code)
        sessions[client] = (state, 0)
        try:
            with state.active():
                return await wrapped(*args, **kwargs)
        except BaseException as exc:
            sessions.pop(client, None)
            state.finish(error=exc)
            raise

    def end_session(client, error=None):
        session = sessions.pop(client, None)
        if session:
            state, byte_count = session
            seconds = byte_count / (2 * client.sample_rate)
            state.put(S.GEN_AI_REQUEST_AUDIO_DURATION, seconds)
            if OpenlitConfig.capture_message_content:
                state.text(
                    S.GEN_AI_OUTPUT_MESSAGES,
                    "assistant",
                    " ".join(event.text for event in client.transcripts if event.text),
                )
            state.finish(error=error, cost=state.audio_cost(seconds))

    async def send(wrapped, client, args, kwargs):
        try:
            result = await wrapped(*args, **kwargs)
        except BaseException as exc:
            end_session(client, exc)
            raise
        if client in sessions:
            state, count = sessions[client]
            sessions[client] = (
                state,
                count + len(args[0] if args else kwargs["audio_chunk"]),
            )
        return result

    async def close(wrapped, client, args, kwargs):
        try:
            return await wrapped(*args, **kwargs)
        except BaseException as exc:
            end_session(client, exc)
            raise
        finally:
            end_session(client)

    async def events(wrapped, client, args, kwargs):
        async for event in wrapped(*args, **kwargs):
            if client in sessions:
                state, _ = sessions[client]
                if type(event).__name__ == "StreamTranscriptEvent":
                    state.chunk()
                elif type(event).__name__ == "StreamErrorEvent":
                    end_session(client, RuntimeError())
            yield event
        end_session(client)

    def batch_state(client, args, kwargs, method):
        submit = method in ("create_job", "transcribe")
        config = getattr(client, "config", None) or {}
        model = (
            (kwargs.get("model") or _DEFAULT_MODEL) if submit else config.get("model")
        )
        owner = getattr(client, "_client", None) or getattr(client, "_sync", client)
        operation = (
            S.GEN_AI_OPERATION_TYPE_SPEECH_TO_TEXT
            if submit
            else f"gnani.batch.{method}"
        )
        state = SpeechSpan(
            tracer, version, operation, model, "batch", getattr(owner, "base_url", None)
        )
        if submit:
            state.put(
                S.GEN_AI_REQUEST_AUDIO_LANGUAGE,
                kwargs.get("language_code", args[1] if len(args) > 1 else "en-IN"),
            )
        return state

    def batch_result(state, result, client):
        job = getattr(result, "job", result)
        state.put("gnani.batch.job.id", getattr(job, "id", getattr(client, "id", None)))
        state.put(
            "gnani.batch.status",
            getattr(job, "status", getattr(client, "status", None)),
        )
        # BatchResult.files is already populated. BatchFile.text would download a signed URL.
        files = getattr(result, "files", None)
        if isinstance(files, list) and files:
            durations = [f.duration for f in files]
            if all(
                isinstance(seconds, (int, float)) and seconds >= 0
                for seconds in durations
            ):
                seconds = sum(durations)
                state.put(S.GEN_AI_REQUEST_AUDIO_DURATION, seconds)
                state.finish(cost=state.audio_cost(seconds))

    def batch(wrapped, client, args, kwargs):
        if _BATCH_ACTIVE.get():
            return wrapped(*args, **kwargs)
        state = batch_state(client, args, kwargs, wrapped.__name__)
        token = _BATCH_ACTIVE.set(True)
        try:
            with state.active():
                result = wrapped(*args, **kwargs)
            batch_result(state, result, client)
            return result
        except BaseException as exc:
            state.finish(error=exc)
            raise
        finally:
            _BATCH_ACTIVE.reset(token)
            state.finish()

    async def async_batch(wrapped, client, args, kwargs):
        if _BATCH_ACTIVE.get():
            return await wrapped(*args, **kwargs)
        state = batch_state(client, args, kwargs, wrapped.__name__)
        token = _BATCH_ACTIVE.set(True)
        try:
            with state.active():
                result = await wrapped(*args, **kwargs)
            batch_result(state, result, client)
            return result
        except BaseException as exc:
            state.finish(error=exc)
            raise
        finally:
            _BATCH_ACTIVE.reset(token)
            state.finish()

    def download(wrapped, _client, args, kwargs):
        # Generic HTTP tracing would publish the signed query string.
        with suppress_http_instrumentation():
            return wrapped(*args, **kwargs)

    patch("gnani.stt.batch", "BatchFile", "_download", download)
    for method in ("transcribe", "transcribe_bytes"):
        patch("gnani.stt.client", "GnaniSTTClient", method, rest)
    for method, wrapper in (
        ("connect", connect),
        ("send_audio", send),
        ("close", close),
        ("_event_iterator", events),
    ):
        patch("gnani.stt.client", "GnaniSTTStreamClient", method, wrapper)
    for module, prefix, wrapper in (
        ("gnani.stt.batch", "", batch),
        ("gnani.stt.batch_async", "Async", async_batch),
    ):
        for method in ("transcribe", "create_job", "get_job"):
            patch(module, prefix + "GnaniSTTBatchClient", method, wrapper)
        for method in ("start", "wait", "refresh", "files", "cancel"):
            patch(module, prefix + "BatchJob", method, wrapper)
