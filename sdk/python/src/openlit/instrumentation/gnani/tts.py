"""Trace a Timbre synthesis until its audio is delivered or the caller closes it."""

from openlit.semcov import SemanticConvention as S


def register(patch, make_span):
    """Wrap the generators themselves so collector convenience methods do not double count."""

    def start(client, args, kwargs, transport):
        text = args[0] if args else kwargs.get("text")
        model = kwargs.get("model", "timbre-v2.5")
        address = getattr(client, "base_url", None) or getattr(client, "_ws_url", None)
        span = make_span(
            S.GEN_AI_OPERATION_TYPE_TEXT_TO_SPEECH,
            model,
            transport,
            address,
        )
        span.put(
            S.GEN_AI_REQUEST_AUDIO_VOICE,
            args[1] if len(args) > 1 else kwargs.get("voice", "Pranav"),
        )
        span.put(S.GEN_AI_REQUEST_AUDIO_LANGUAGE, kwargs.get("language"))
        span.text(S.GEN_AI_INPUT_MESSAGES, "user", text)
        chars = len(text) if isinstance(text, str) else None
        span.put("gnani.tts.input.characters", chars)
        return span, span.audio_cost(chars / 1000 if chars is not None else None)

    def rest(wrapped, client, args, kwargs):
        if kwargs.get("speaker_embedding") is not None:
            return wrapped(*args, **kwargs)
        span, cost = start(client, args, kwargs, "rest")
        try:
            with span.active():
                result = wrapped(*args, **kwargs)
            span.finish(cost=cost)
            return result
        except BaseException as exc:
            span.finish(error=exc)
            raise

    def sse(wrapped, client, args, kwargs):
        if kwargs.get("speaker_embedding") is not None:
            yield from wrapped(*args, **kwargs)
            return
        span, _ = start(client, args, kwargs, "sse")
        stream = wrapped(*args, **kwargs)
        try:
            while True:
                with span.active():
                    chunk = next(stream)
                span.chunk()
                yield chunk
        except StopIteration:
            # The SDK yields PCM only; premature EOF and a final event look identical.
            span.finish()
        except GeneratorExit:
            raise
        except BaseException as exc:
            span.finish(error=exc)
            raise
        finally:
            try:
                stream.close()
            finally:
                span.finish()

    async def realtime(wrapped, client, args, kwargs):
        stream = wrapped(*args, **kwargs)
        span, cost = start(client, args, kwargs, "websocket")
        try:
            while True:
                with span.active():
                    item = await stream.__anext__()
                if (
                    isinstance(item, bytes)
                    or type(item).__name__ == "TTSAudioChunkEvent"
                ):
                    span.chunk()
                elif type(item).__name__ == "TTSCompletedEvent":
                    span.put(S.GEN_AI_RESPONSE_ID, item.request_id)
                    span.finish(cost=cost)
                yield item
        except StopAsyncIteration:
            # The bytes-only path also ends normally after a dropped connection.
            span.finish()
        except GeneratorExit:
            raise
        except BaseException as exc:
            span.finish(error=exc)
            raise
        finally:
            try:
                await stream.aclose()
            finally:
                span.finish()

    def realtime_synthesis(wrapped, client, args, kwargs):
        if kwargs.get("speaker_embedding") is not None:
            return wrapped(*args, **kwargs)
        return realtime(wrapped, client, args, kwargs)

    patch("gnani.tts.client", "GnaniTTSClient", "synthesize", rest)
    patch("gnani.tts.client", "GnaniTTSStreamClient", "synthesize_stream", sse)
    for method in ("synthesize", "synthesize_events"):
        patch("gnani.tts.client", "GnaniTTSRealtimeClient", method, realtime_synthesis)
