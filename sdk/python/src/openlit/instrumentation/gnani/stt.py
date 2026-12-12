"""Instrument the Prisma REST, realtime and batch clients."""

from contextvars import ContextVar
from contextlib import nullcontext
from dataclasses import dataclass
from functools import partial
from weakref import WeakKeyDictionary

from opentelemetry.instrumentation.utils import suppress_http_instrumentation

from openlit.semcov import SemanticConvention as S

_BATCH_ACTIVE = ContextVar("openlit_gnani_batch_active", default=False)
_DEFAULT_MODEL = "prisma-v2.5"


@dataclass
class _Session:
    span: object
    sent_bytes: int = 0
    sending: int = 0


def register(patch, make_span):
    """Install hooks only on the published Gnani client, never on global transports."""
    speech = partial(make_span, S.GEN_AI_OPERATION_TYPE_SPEECH_TO_TEXT)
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
        # The native client holds one socket. Reconnecting replaces that session.
        end_session(client)
        state = speech(client.model or _DEFAULT_MODEL, "websocket", client._ws_url)
        state.put(S.GEN_AI_REQUEST_AUDIO_LANGUAGE, client.language_code)
        session = sessions[client] = _Session(state)
        try:
            with state.active():
                return await wrapped(*args, **kwargs)
        except BaseException as exc:
            if sessions.get(client) is session:
                end_session(client, exc)
            raise

    def end_session(client, error=None):
        session = sessions.pop(client, None)
        if session:
            state = session.span
            # A pending write may or may not have reached the socket.
            seconds = (
                None
                if session.sending
                else session.sent_bytes / (2 * client.sample_rate)
            )
            state.put(S.GEN_AI_REQUEST_AUDIO_DURATION, seconds)
            if state.capture:
                state.text(
                    S.GEN_AI_OUTPUT_MESSAGES,
                    "assistant",
                    " ".join(event.text for event in client.transcripts if event.text),
                )
            state.finish(error=error, cost=state.audio_cost(seconds))

    async def send(wrapped, client, args, kwargs):
        session = sessions.get(client)
        if not session:
            return await wrapped(*args, **kwargs)
        session.sending += 1
        try:
            with session.span.active():
                result = await wrapped(*args, **kwargs)
            session.sent_bytes += len(args[0] if args else kwargs["audio_chunk"])
            return result
        except BaseException as exc:
            if sessions.get(client) is session:
                end_session(client, exc)
            raise
        finally:
            session.sending -= 1

    async def close(wrapped, client, args, kwargs):
        session = sessions.get(client)
        try:
            with session.span.active() if session else nullcontext():
                return await wrapped(*args, **kwargs)
        except BaseException as exc:
            end_session(client, exc)
            raise
        finally:
            end_session(client)

    async def events(wrapped, client, args, kwargs):
        try:
            async for event in wrapped(*args, **kwargs):
                session = sessions.get(client)
                if session:
                    if type(event).__name__ == "StreamTranscriptEvent":
                        session.span.chunk()
                    elif type(event).__name__ == "StreamErrorEvent":
                        end_session(client, RuntimeError())
                yield event
        except GeneratorExit:
            # An application can stop reading events while the same socket stays open.
            raise
        except BaseException as exc:
            end_session(client, exc)
            raise
        else:
            end_session(client)

    def batch_state(client, args, kwargs, method):
        submit = method in ("create_job", "transcribe")
        config = getattr(client, "config", None) or {}
        model = (
            (kwargs.get("model") or _DEFAULT_MODEL) if submit else config.get("model")
        )
        job = getattr(client, "_j", client)  # AsyncBatchJob delegates to its sync job.
        owner = getattr(job, "_client", None) or getattr(job, "_sync", job)
        operation = (
            S.GEN_AI_OPERATION_TYPE_SPEECH_TO_TEXT
            if submit
            else f"gnani.batch.{method}"
        )
        state = make_span(operation, model, "batch", getattr(owner, "base_url", None))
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
