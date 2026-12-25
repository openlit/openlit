"""
Module for monitoring OpenAI API calls.
"""

import time
import inspect
from contextlib import suppress
from functools import wraps
from opentelemetry import trace as trace_api, context as context_api
from opentelemetry.trace import SpanKind
from openlit.__helpers import (
    handle_exception,
    record_completion_metrics,
    record_embedding_metrics,
    set_server_address_and_port,
    is_framework_llm_active,
)
from openlit.instrumentation.openai.utils import (
    process_chat_chunk,
    process_response_chunk,
    process_chat_response,
    process_streaming_chat_response,
    process_streaming_response_response,
    process_response_response,
    process_embedding_response,
    image_provider,
    process_image_response,
    process_audio_response,
    process_transcription_response,
    process_moderation_response,
    process_lightweight_response,
    set_openai_request_params,
    set_openai_request_span_attributes,
    set_span_error_type,
)
from openlit.semcov import SemanticConvention


def async_chat_completions(
    version,
    environment,
    application_name,
    tracer,
    pricing_info,
    capture_message_content,
    metrics,
    disable_metrics,
    event_provider=None,
):
    """
    Generates a telemetry wrapper for OpenAI async chat completions.
    """

    class TracedAsyncStream:
        """
        Wrapper for async streaming responses to collect telemetry.
        """

        def __init__(
            self,
            wrapped,
            span,
            span_name,
            kwargs,
            server_address,
            server_port,
            event_provider=None,
        ):
            self.__wrapped__ = wrapped
            self._span = span
            self._span_name = span_name
            self._llmresponse = ""
            self._response_id = ""
            self._response_model = ""
            self._finish_reason = ""
            self._system_fingerprint = ""
            self._service_tier = "auto"
            self._tools = None
            self._kwargs = kwargs
            self._start_time = time.time()
            self._end_time = None
            self._timestamps = []
            self._ttft = 0
            self._tbt = 0
            self._server_address = server_address
            self._server_port = server_port
            self._event_provider = event_provider
            self._streaming_response_processed = False
            self._streaming_failed = False

        async def __aenter__(self):
            await self.__wrapped__.__aenter__()
            return self

        async def __aexit__(self, exc_type, exc_value, traceback):
            await self.close()

        def __aiter__(self):
            return self

        @property
        def __class__(self):
            """Preserve isinstance(response, openai.AsyncStream) checks (#1704)."""
            return self.__wrapped__.__class__

        def __getattr__(self, name):
            """Delegate attribute access to the wrapped object."""
            return getattr(self.__wrapped__, name)

        def __del__(self):
            """Export the span when a caller drops the stream without closing it.

            A bare ``async for chunk in stream:`` that breaks reaches none of the
            paths that finalize the span, so the span would never be exported.
            """
            if self.__dict__.get("_span") is None:
                return
            try:
                self._finalize_streaming_span()
            except Exception:  # pragma: no cover - a GC callback must not raise
                pass

        async def close(self):
            """Close the wrapped stream and finalize the span if it has not ended yet."""
            try:
                await self.__wrapped__.close()
            finally:
                self._finalize_streaming_span()

        def _finalize_streaming_span(self, error=None):
            if self._streaming_response_processed:
                return
            self._streaming_response_processed = True
            self._streaming_failed = error is not None
            try:
                with self._span:
                    if error is not None:
                        handle_exception(self._span, error)
                    process_streaming_chat_response(
                        self,
                        pricing_info=pricing_info,
                        environment=environment,
                        application_name=application_name,
                        metrics=metrics,
                        capture_message_content=capture_message_content,
                        disable_metrics=disable_metrics,
                        version=version,
                        event_provider=self._event_provider,
                    )
            except Exception as e:
                if error is None:
                    handle_exception(self._span, e)

        async def __anext__(self):
            try:
                chunk = await self.__wrapped__.__anext__()
                process_chat_chunk(self, chunk)
                return chunk
            except StopAsyncIteration:
                self._finalize_streaming_span()
                raise
            except BaseException as e:
                # A read error or Ctrl-C mid-stream never reaches
                # StopAsyncIteration; end the span with the error instead of leaking it.
                self._fail_streaming_span(e)
                raise

        def _fail_streaming_span(self, error):
            """Finalize received telemetry without clearing the read error."""
            self._finalize_streaming_span(error)

    async def wrapper(wrapped, instance, args, kwargs):
        """
        Wraps the OpenAI async chat completions call.
        """

        if is_framework_llm_active():
            return await wrapped(*args, **kwargs)

        streaming = kwargs.get("stream", False)
        server_address, server_port = set_server_address_and_port(
            instance, "api.openai.com", 443
        )
        request_model = kwargs.get("model", "gpt-4o")

        span_name = f"{SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT} {request_model}"

        if streaming:
            span = tracer.start_span(span_name, kind=SpanKind.CLIENT)
            start_time = time.time()
            set_openai_request_span_attributes(
                span,
                SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
                server_address,
                server_port,
                request_model,
                environment,
                application_name,
                True,
                version,
            )
            ctx = trace_api.set_span_in_context(span)
            token = context_api.attach(ctx)
            try:
                awaited_wrapped = await wrapped(*args, **kwargs)
            except BaseException as e:
                try:
                    try:
                        err_type = set_span_error_type(span, e)
                        set_openai_request_params(span, kwargs)
                        if not disable_metrics and metrics:
                            record_completion_metrics(
                                metrics,
                                SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
                                SemanticConvention.GEN_AI_SYSTEM_OPENAI,
                                server_address,
                                server_port,
                                request_model,
                                kwargs.get("model", "unknown"),
                                environment,
                                application_name,
                                start_time,
                                time.time(),
                                0,
                                0,
                                0,
                                None,
                                None,
                                error_type=err_type,
                            )
                    except Exception:
                        # Telemetry errors must not replace the original exception or cancellation.
                        pass
                finally:
                    context_api.detach(token)
                    span.end()
                raise
            context_api.detach(token)

            return TracedAsyncStream(
                awaited_wrapped,
                span,
                span_name,
                kwargs,
                server_address,
                server_port,
                event_provider,
            )

        else:
            deferred = False
            with tracer.start_as_current_span(
                span_name,
                kind=SpanKind.CLIENT,
                end_on_exit=False,
                record_exception=False,
            ) as span:
                start_time = time.time()
                set_openai_request_span_attributes(
                    span,
                    SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
                    server_address,
                    server_port,
                    request_model,
                    environment,
                    application_name,
                    False,
                    version,
                )
                try:
                    response = await wrapped(*args, **kwargs)
                except BaseException as e:
                    err_type = set_span_error_type(span, e)
                    set_openai_request_params(span, kwargs)
                    if not disable_metrics and metrics:
                        record_completion_metrics(
                            metrics,
                            SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
                            SemanticConvention.GEN_AI_SYSTEM_OPENAI,
                            server_address,
                            server_port,
                            request_model,
                            kwargs.get("model", "unknown"),
                            environment,
                            application_name,
                            start_time,
                            time.time(),
                            0,
                            0,
                            0,
                            None,
                            None,
                            error_type=err_type,
                        )
                    span.end()
                    raise

                try:
                    def record_response(parsed):
                        process_chat_response(
                            response=parsed,
                            request_model=request_model,
                            pricing_info=pricing_info,
                            server_port=server_port,
                            server_address=server_address,
                            environment=environment,
                            application_name=application_name,
                            metrics=metrics,
                            start_time=start_time,
                            span=span,
                            capture_message_content=capture_message_content,
                            disable_metrics=disable_metrics,
                            version=version,
                            event_provider=event_provider,
                            **kwargs,
                        )

                    if inspect.iscoroutinefunction(getattr(response, "parse", None)):
                        original_parse = response.parse
                        original_close = response.close
                        finalized = False

                        def finalize(parsed=None, error=None):
                            nonlocal finalized
                            if finalized:
                                return
                            finalized = True
                            try:
                                token = context_api.attach(trace_api.set_span_in_context(span))
                                try:
                                    if error is not None:
                                        handle_exception(span, error)
                                    elif parsed is not None:
                                        record_response(parsed)
                                finally:
                                    context_api.detach(token)
                            except Exception as exc:
                                handle_exception(span, exc)
                            finally:
                                span.end()

                        async def close_cancelled_response():
                            # Close failures must not mask the original cancellation.
                            with suppress(BaseException):
                                await original_close()

                        @wraps(original_parse)
                        async def traced_parse(*parse_args, **parse_kwargs):
                            try:
                                parsed = await original_parse(*parse_args, **parse_kwargs)
                            except BaseException as exc:
                                if not isinstance(exc, Exception):
                                    await close_cancelled_response()
                                finalize(error=exc)
                                raise
                            if not finalized:
                                try:
                                    telemetry_response = (
                                        await original_parse()
                                        if parse_kwargs.get("to") is not None
                                        else parsed
                                    )
                                    finalize(parsed=telemetry_response)
                                except BaseException as exc:
                                    if not isinstance(exc, Exception):
                                        await close_cancelled_response()
                                    finalize(error=exc)
                                    if not isinstance(exc, Exception):
                                        raise
                            return parsed

                        @wraps(original_close)
                        async def traced_close():
                            try:
                                return await original_close()
                            except BaseException as exc:
                                finalize(error=exc)
                                raise
                            finally:
                                finalize()

                        response.parse = traced_parse
                        response.close = traced_close
                        deferred = True
                    else:
                        record_response(response)

                except Exception as e:
                    handle_exception(span, e)
                    if not disable_metrics and metrics:
                        record_completion_metrics(
                            metrics,
                            SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
                            SemanticConvention.GEN_AI_SYSTEM_OPENAI,
                            server_address,
                            server_port,
                            request_model,
                            kwargs.get("model", "unknown"),
                            environment,
                            application_name,
                            start_time,
                            time.time(),
                            0,
                            0,
                            0,
                            None,
                            None,
                            error_type=type(e).__name__ or "_OTHER",
                        )

                finally:
                    if not deferred:
                        span.end()

                return response

    return wrapper


def async_responses(
    version,
    environment,
    application_name,
    tracer,
    pricing_info,
    capture_message_content,
    metrics,
    disable_metrics,
    event_provider=None,
):
    """
    Generates a telemetry wrapper for OpenAI async responses API.
    """

    class TracedAsyncStream:
        """
        Wrapper for async streaming responses to collect telemetry.
        """

        def __init__(
            self,
            wrapped,
            span,
            span_name,
            kwargs,
            server_address,
            server_port,
            event_provider=None,
        ):
            self.__wrapped__ = wrapped
            self._span = span
            self._span_name = span_name
            self._llmresponse = ""
            self._response_id = ""
            self._response_model = ""
            self._finish_reason = ""
            # Do not default _reasoning_tokens. Absence means no usage was
            # received yet; a literal 0 is a measured zero and would be emitted
            # as reported=true if the stream ends without response.completed.
            self._operation_type = "responses"
            self._service_tier = "default"
            self._tools = None
            self._response_tools = None
            self._kwargs = kwargs
            self._start_time = time.time()
            self._end_time = None
            self._timestamps = []
            self._ttft = 0
            self._tbt = 0
            self._server_address = server_address
            self._server_port = server_port
            self._event_provider = event_provider
            self._streaming_response_processed = False
            self._streaming_failed = False

        async def __aenter__(self):
            await self.__wrapped__.__aenter__()
            return self

        async def __aexit__(self, exc_type, exc_value, traceback):
            await self.close()

        def __aiter__(self):
            return self

        @property
        def __class__(self):
            """Preserve isinstance(response, openai.AsyncStream) checks (#1704)."""
            return self.__wrapped__.__class__

        def __getattr__(self, name):
            """Delegate attribute access to the wrapped object."""
            return getattr(self.__wrapped__, name)

        def __del__(self):
            """Export the span when a caller drops the stream without closing it.

            A bare ``async for chunk in stream:`` that breaks reaches none of the
            paths that finalize the span, so the span would never be exported.
            """
            if self.__dict__.get("_span") is None:
                return
            try:
                self._finalize_streaming_span()
            except Exception:  # pragma: no cover - a GC callback must not raise
                pass

        async def close(self):
            """Close the wrapped stream and finalize the span if it has not ended yet."""
            try:
                await self.__wrapped__.close()
            finally:
                self._finalize_streaming_span()

        def _finalize_streaming_span(self, error=None):
            if self._streaming_response_processed:
                return
            self._streaming_response_processed = True
            self._streaming_failed = error is not None
            try:
                with self._span:
                    if error is not None:
                        handle_exception(self._span, error)
                    process_streaming_response_response(
                        self,
                        pricing_info=pricing_info,
                        environment=environment,
                        application_name=application_name,
                        metrics=metrics,
                        capture_message_content=capture_message_content,
                        disable_metrics=disable_metrics,
                        version=version,
                        event_provider=self._event_provider,
                    )
            except Exception as e:
                if error is None:
                    handle_exception(self._span, e)

        async def __anext__(self):
            try:
                chunk = await self.__wrapped__.__anext__()
                process_response_chunk(self, chunk)
                return chunk
            except StopAsyncIteration:
                self._finalize_streaming_span()
                raise
            except BaseException as e:
                # A read error or Ctrl-C mid-stream never reaches
                # StopAsyncIteration; end the span with the error instead of leaking it.
                self._fail_streaming_span(e)
                raise

        def _fail_streaming_span(self, error):
            """Finalize received telemetry without clearing the read error."""
            self._finalize_streaming_span(error)

    async def wrapper(wrapped, instance, args, kwargs):
        """
        Wraps the OpenAI async responses API call.
        """

        # Same guard as async chat completions. The flag is held for the
        # whole framework call, including stream iteration that happens
        # inside that call.
        if is_framework_llm_active():
            return await wrapped(*args, **kwargs)

        streaming = kwargs.get("stream", False)
        server_address, server_port = set_server_address_and_port(
            instance, "api.openai.com", 443
        )
        request_model = kwargs.get("model", "gpt-4o")

        span_name = f"{SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT} {request_model}"

        if streaming:
            span = tracer.start_span(span_name, kind=SpanKind.CLIENT)
            start_time = time.time()
            set_openai_request_span_attributes(
                span,
                SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
                server_address,
                server_port,
                request_model,
                environment,
                application_name,
                True,
                version,
            )
            ctx = trace_api.set_span_in_context(span)
            token = context_api.attach(ctx)
            try:
                awaited_wrapped = await wrapped(*args, **kwargs)
            except BaseException as e:
                try:
                    try:
                        err_type = set_span_error_type(span, e)
                        set_openai_request_params(span, kwargs)
                        if not disable_metrics and metrics:
                            record_completion_metrics(
                                metrics,
                                SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
                                SemanticConvention.GEN_AI_SYSTEM_OPENAI,
                                server_address,
                                server_port,
                                request_model,
                                kwargs.get("model", "unknown"),
                                environment,
                                application_name,
                                start_time,
                                time.time(),
                                0,
                                0,
                                0,
                                None,
                                None,
                                error_type=err_type,
                            )
                    except Exception:
                        # Telemetry errors must not replace the original exception or cancellation.
                        pass
                finally:
                    context_api.detach(token)
                    span.end()
                raise
            context_api.detach(token)

            return TracedAsyncStream(
                awaited_wrapped,
                span,
                span_name,
                kwargs,
                server_address,
                server_port,
                event_provider,
            )

        else:
            with tracer.start_as_current_span(
                span_name, kind=SpanKind.CLIENT, record_exception=False
            ) as span:
                start_time = time.time()
                set_openai_request_span_attributes(
                    span,
                    SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
                    server_address,
                    server_port,
                    request_model,
                    environment,
                    application_name,
                    False,
                    version,
                )
                try:
                    response = await wrapped(*args, **kwargs)
                except Exception as e:
                    err_type = set_span_error_type(span, e)
                    set_openai_request_params(span, kwargs)
                    if not disable_metrics and metrics:
                        record_completion_metrics(
                            metrics,
                            SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
                            SemanticConvention.GEN_AI_SYSTEM_OPENAI,
                            server_address,
                            server_port,
                            request_model,
                            kwargs.get("model", "unknown"),
                            environment,
                            application_name,
                            start_time,
                            time.time(),
                            0,
                            0,
                            0,
                            None,
                            None,
                            error_type=err_type,
                        )
                    raise

                try:
                    response = process_response_response(
                        response=response,
                        request_model=request_model,
                        pricing_info=pricing_info,
                        server_port=server_port,
                        server_address=server_address,
                        environment=environment,
                        application_name=application_name,
                        metrics=metrics,
                        start_time=start_time,
                        span=span,
                        capture_message_content=capture_message_content,
                        disable_metrics=disable_metrics,
                        version=version,
                        event_provider=event_provider,
                        **kwargs,
                    )

                except Exception as e:
                    handle_exception(span, e)
                    if not disable_metrics and metrics:
                        record_completion_metrics(
                            metrics,
                            SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
                            SemanticConvention.GEN_AI_SYSTEM_OPENAI,
                            server_address,
                            server_port,
                            request_model,
                            "unknown",
                            environment,
                            application_name,
                            start_time,
                            time.time(),
                            0,
                            0,
                            0,
                            None,
                            None,
                            error_type=type(e).__name__ or "_OTHER",
                        )

                return response

    return wrapper


def async_chat_completions_parse(
    version,
    environment,
    application_name,
    tracer,
    pricing_info,
    capture_message_content,
    metrics,
    disable_metrics,
    event_provider=None,
):
    """
    Generates a telemetry wrapper for OpenAI async chat completions parse.
    """

    async def wrapper(wrapped, instance, args, kwargs):
        """
        Wraps the OpenAI async chat completions parse call.
        """

        server_address, server_port = set_server_address_and_port(
            instance, "api.openai.com", 443
        )
        request_model = kwargs.get("model", "gpt-4o")

        span_name = f"{SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT} {request_model}"

        with tracer.start_as_current_span(span_name, kind=SpanKind.CLIENT) as span:
            start_time = time.time()
            set_openai_request_span_attributes(
                span,
                SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
                server_address,
                server_port,
                request_model,
                environment,
                application_name,
                False,
                version,
            )
            try:
                response = await wrapped(*args, **kwargs)
            except Exception as e:
                err_type = set_span_error_type(span, e)
                if not disable_metrics and metrics:
                    record_completion_metrics(
                        metrics,
                        SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
                        SemanticConvention.GEN_AI_SYSTEM_OPENAI,
                        server_address,
                        server_port,
                        request_model,
                        "unknown",
                        environment,
                        application_name,
                        start_time,
                        time.time(),
                        0,
                        0,
                        0,
                        None,
                        None,
                        error_type=err_type,
                    )
                raise

            try:
                response = process_chat_response(
                    response=response,
                    request_model=request_model,
                    pricing_info=pricing_info,
                    server_port=server_port,
                    server_address=server_address,
                    environment=environment,
                    application_name=application_name,
                    metrics=metrics,
                    start_time=start_time,
                    span=span,
                    capture_message_content=capture_message_content,
                    disable_metrics=disable_metrics,
                    version=version,
                    event_provider=event_provider,
                    **kwargs,
                )

            except Exception as e:
                handle_exception(span, e)
                if not disable_metrics and metrics:
                    record_completion_metrics(
                        metrics,
                        SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
                        SemanticConvention.GEN_AI_SYSTEM_OPENAI,
                        server_address,
                        server_port,
                        request_model,
                        "unknown",
                        environment,
                        application_name,
                        start_time,
                        time.time(),
                        0,
                        0,
                        0,
                        None,
                        None,
                        error_type=type(e).__name__ or "_OTHER",
                    )

            return response

    return wrapper


def async_embedding(
    version,
    environment,
    application_name,
    tracer,
    pricing_info,
    capture_message_content,
    metrics,
    disable_metrics,
    event_provider=None,
):
    """
    Generates a telemetry wrapper for OpenAI async embeddings.
    """

    async def wrapper(wrapped, instance, args, kwargs):
        """
        Wraps the OpenAI async embeddings call.
        """

        server_address, server_port = set_server_address_and_port(
            instance, "api.openai.com", 443
        )
        request_model = kwargs.get("model", "text-embedding-ada-002")

        span_name = (
            f"{SemanticConvention.GEN_AI_OPERATION_TYPE_EMBEDDING} {request_model}"
        )

        with tracer.start_as_current_span(span_name, kind=SpanKind.CLIENT) as span:
            start_time = time.time()
            set_openai_request_span_attributes(
                span,
                SemanticConvention.GEN_AI_OPERATION_TYPE_EMBEDDING,
                server_address,
                server_port,
                request_model,
                environment,
                application_name,
                False,
                version,
            )
            try:
                response = await wrapped(*args, **kwargs)
            except Exception as e:
                err_type = set_span_error_type(span, e)
                if not disable_metrics and metrics:
                    record_embedding_metrics(
                        metrics,
                        SemanticConvention.GEN_AI_OPERATION_TYPE_EMBEDDING,
                        SemanticConvention.GEN_AI_SYSTEM_OPENAI,
                        server_address,
                        server_port,
                        request_model,
                        "unknown",
                        environment,
                        application_name,
                        start_time,
                        time.time(),
                        0,
                        0,
                        error_type=err_type,
                    )
                raise

            try:
                response = process_embedding_response(
                    response=response,
                    request_model=request_model,
                    pricing_info=pricing_info,
                    server_port=server_port,
                    server_address=server_address,
                    environment=environment,
                    application_name=application_name,
                    metrics=metrics,
                    start_time=start_time,
                    span=span,
                    capture_message_content=capture_message_content,
                    disable_metrics=disable_metrics,
                    version=version,
                    event_provider=event_provider,
                    **kwargs,
                )

            except Exception as e:
                handle_exception(span, e)
                if not disable_metrics and metrics:
                    record_embedding_metrics(
                        metrics,
                        SemanticConvention.GEN_AI_OPERATION_TYPE_EMBEDDING,
                        SemanticConvention.GEN_AI_SYSTEM_OPENAI,
                        server_address,
                        server_port,
                        request_model,
                        "unknown",
                        environment,
                        application_name,
                        start_time,
                        time.time(),
                        0,
                        0,
                        error_type=type(e).__name__ or "_OTHER",
                    )

            return response

    return wrapper


def async_image_generate(
    version,
    environment,
    application_name,
    tracer,
    pricing_info,
    capture_message_content,
    metrics,
    disable_metrics,
    event_provider=None,
):
    """
    Generates a telemetry wrapper for OpenAI async image generation.
    """

    async def wrapper(wrapped, instance, args, kwargs):
        """
        Wraps the OpenAI async image generation call.
        """

        server_address, server_port = set_server_address_and_port(
            instance, "api.openai.com", 443
        )
        request_model = kwargs.get("model", "dall-e-2")

        span_name = f"{SemanticConvention.GEN_AI_OPERATION_TYPE_IMAGE} {request_model}"

        with tracer.start_as_current_span(span_name, kind=SpanKind.CLIENT) as span:
            start_time = time.time()
            set_openai_request_span_attributes(
                span,
                SemanticConvention.GEN_AI_OPERATION_TYPE_IMAGE,
                server_address,
                server_port,
                request_model,
                environment,
                application_name,
                False,
                version,
            )
            try:
                response = await wrapped(*args, **kwargs)
            except Exception as e:
                set_span_error_type(span, e)
                raise
            end_time = time.time()

            try:
                response = process_image_response(
                    response=response,
                    request_model=request_model,
                    pricing_info=pricing_info,
                    server_port=server_port,
                    server_address=server_address,
                    environment=environment,
                    application_name=application_name,
                    metrics=metrics,
                    start_time=start_time,
                    end_time=end_time,
                    span=span,
                    capture_message_content=capture_message_content,
                    disable_metrics=disable_metrics,
                    version=version,
                    event_provider=event_provider,
                    **kwargs,
                )

            except Exception as e:
                handle_exception(span, e)
                if not disable_metrics and metrics:
                    record_completion_metrics(
                        metrics,
                        SemanticConvention.GEN_AI_OPERATION_TYPE_IMAGE,
                        image_provider(server_address),
                        server_address,
                        server_port,
                        request_model,
                        "unknown",
                        environment,
                        application_name,
                        start_time,
                        end_time,
                        0,
                        0,
                        0,
                        None,
                        None,
                        error_type=type(e).__name__ or "_OTHER",
                    )

            return response

    return wrapper


def async_image_variations(
    version,
    environment,
    application_name,
    tracer,
    pricing_info,
    capture_message_content,
    metrics,
    disable_metrics,
    event_provider=None,
):
    """
    Generates a telemetry wrapper for OpenAI async image variations.
    """

    async def wrapper(wrapped, instance, args, kwargs):
        """
        Wraps the OpenAI async image variations call.
        """

        server_address, server_port = set_server_address_and_port(
            instance, "api.openai.com", 443
        )
        request_model = kwargs.get("model", "dall-e-2")

        span_name = f"{SemanticConvention.GEN_AI_OPERATION_TYPE_IMAGE} {request_model}"

        with tracer.start_as_current_span(span_name, kind=SpanKind.CLIENT) as span:
            start_time = time.time()
            set_openai_request_span_attributes(
                span,
                SemanticConvention.GEN_AI_OPERATION_TYPE_IMAGE,
                server_address,
                server_port,
                request_model,
                environment,
                application_name,
                False,
                version,
            )
            try:
                response = await wrapped(*args, **kwargs)
            except Exception as e:
                set_span_error_type(span, e)
                raise
            end_time = time.time()

            try:
                response = process_image_response(
                    response=response,
                    request_model=request_model,
                    pricing_info=pricing_info,
                    server_port=server_port,
                    server_address=server_address,
                    environment=environment,
                    application_name=application_name,
                    metrics=metrics,
                    start_time=start_time,
                    end_time=end_time,
                    span=span,
                    capture_message_content=capture_message_content,
                    disable_metrics=disable_metrics,
                    version=version,
                    event_provider=event_provider,
                    **kwargs,
                )

            except Exception as e:
                handle_exception(span, e)
                if not disable_metrics and metrics:
                    record_completion_metrics(
                        metrics,
                        SemanticConvention.GEN_AI_OPERATION_TYPE_IMAGE,
                        image_provider(server_address),
                        server_address,
                        server_port,
                        request_model,
                        "unknown",
                        environment,
                        application_name,
                        start_time,
                        end_time,
                        0,
                        0,
                        0,
                        None,
                        None,
                        error_type=type(e).__name__ or "_OTHER",
                    )

            return response

    return wrapper


def async_audio_create(
    version,
    environment,
    application_name,
    tracer,
    pricing_info,
    capture_message_content,
    metrics,
    disable_metrics,
    event_provider=None,
):
    """
    Generates a telemetry wrapper for OpenAI async audio creation.
    """

    async def wrapper(wrapped, instance, args, kwargs):
        """
        Wraps the OpenAI async audio creation call.
        """

        server_address, server_port = set_server_address_and_port(
            instance, "api.openai.com", 443
        )
        request_model = kwargs.get("model", "tts-1")

        span_name = f"{SemanticConvention.GEN_AI_OPERATION_TYPE_AUDIO} {request_model}"

        with tracer.start_as_current_span(span_name, kind=SpanKind.CLIENT) as span:
            start_time = time.time()
            set_openai_request_span_attributes(
                span,
                SemanticConvention.GEN_AI_OPERATION_TYPE_AUDIO,
                server_address,
                server_port,
                request_model,
                environment,
                application_name,
                False,
                version,
            )
            try:
                response = await wrapped(*args, **kwargs)
            except Exception as e:
                set_span_error_type(span, e)
                raise
            end_time = time.time()

            try:
                response = process_audio_response(
                    response=response,
                    request_model=request_model,
                    pricing_info=pricing_info,
                    server_port=server_port,
                    server_address=server_address,
                    environment=environment,
                    application_name=application_name,
                    metrics=metrics,
                    start_time=start_time,
                    end_time=end_time,
                    span=span,
                    capture_message_content=capture_message_content,
                    disable_metrics=disable_metrics,
                    version=version,
                    event_provider=event_provider,
                    **kwargs,
                )

            except Exception as e:
                handle_exception(span, e)
                if not disable_metrics and metrics:
                    record_completion_metrics(
                        metrics,
                        SemanticConvention.GEN_AI_OPERATION_TYPE_AUDIO,
                        SemanticConvention.GEN_AI_SYSTEM_OPENAI,
                        server_address,
                        server_port,
                        request_model,
                        "unknown",
                        environment,
                        application_name,
                        start_time,
                        end_time,
                        0,
                        0,
                        0,
                        None,
                        None,
                        error_type=type(e).__name__ or "_OTHER",
                    )

            return response

    return wrapper


def async_audio_transcription(
    version,
    environment,
    application_name,
    tracer,
    pricing_info,
    capture_message_content,
    metrics,
    disable_metrics,
    event_provider=None,
):
    """
    Generates a telemetry wrapper for OpenAI async audio transcription.
    """

    async def wrapper(wrapped, instance, args, kwargs):
        server_address, server_port = set_server_address_and_port(
            instance, "api.openai.com", 443
        )
        request_model = kwargs.get("model", "whisper-1")

        span_name = (
            f"{SemanticConvention.GEN_AI_OPERATION_TYPE_SPEECH_TO_TEXT} {request_model}"
        )

        with tracer.start_as_current_span(span_name, kind=SpanKind.CLIENT) as span:
            start_time = time.time()
            set_openai_request_span_attributes(
                span,
                SemanticConvention.GEN_AI_OPERATION_TYPE_SPEECH_TO_TEXT,
                server_address,
                server_port,
                request_model,
                environment,
                application_name,
                False,
                version,
            )
            try:
                response = await wrapped(*args, **kwargs)
            except Exception as e:
                set_span_error_type(span, e)
                raise
            end_time = time.time()

            try:
                response = process_transcription_response(
                    response=response,
                    request_model=request_model,
                    pricing_info=pricing_info,
                    server_port=server_port,
                    server_address=server_address,
                    environment=environment,
                    application_name=application_name,
                    metrics=metrics,
                    start_time=start_time,
                    end_time=end_time,
                    span=span,
                    capture_message_content=capture_message_content,
                    disable_metrics=disable_metrics,
                    version=version,
                    event_provider=event_provider,
                    **kwargs,
                )

            except Exception as e:
                handle_exception(span, e)

            return response

    return wrapper


def async_audio_translation(
    version,
    environment,
    application_name,
    tracer,
    pricing_info,
    capture_message_content,
    metrics,
    disable_metrics,
    event_provider=None,
):
    """
    Generates a telemetry wrapper for OpenAI async audio translation.
    """

    async def wrapper(wrapped, instance, args, kwargs):
        server_address, server_port = set_server_address_and_port(
            instance, "api.openai.com", 443
        )
        request_model = kwargs.get("model", "whisper-1")

        span_name = (
            f"{SemanticConvention.GEN_AI_OPERATION_TYPE_SPEECH_TO_TEXT} {request_model}"
        )

        with tracer.start_as_current_span(span_name, kind=SpanKind.CLIENT) as span:
            start_time = time.time()
            set_openai_request_span_attributes(
                span,
                SemanticConvention.GEN_AI_OPERATION_TYPE_SPEECH_TO_TEXT,
                server_address,
                server_port,
                request_model,
                environment,
                application_name,
                False,
                version,
            )
            try:
                response = await wrapped(*args, **kwargs)
            except Exception as e:
                set_span_error_type(span, e)
                raise
            end_time = time.time()

            try:
                response = process_transcription_response(
                    response=response,
                    request_model=request_model,
                    pricing_info=pricing_info,
                    server_port=server_port,
                    server_address=server_address,
                    environment=environment,
                    application_name=application_name,
                    metrics=metrics,
                    start_time=start_time,
                    end_time=end_time,
                    span=span,
                    capture_message_content=capture_message_content,
                    disable_metrics=disable_metrics,
                    version=version,
                    event_provider=event_provider,
                    **kwargs,
                )

            except Exception as e:
                handle_exception(span, e)

            return response

    return wrapper


def async_image_edit(
    version,
    environment,
    application_name,
    tracer,
    pricing_info,
    capture_message_content,
    metrics,
    disable_metrics,
    event_provider=None,
):
    """
    Generates a telemetry wrapper for OpenAI async image editing.
    """

    async def wrapper(wrapped, instance, args, kwargs):
        server_address, server_port = set_server_address_and_port(
            instance, "api.openai.com", 443
        )
        request_model = kwargs.get("model", "gpt-image-1")

        span_name = f"{SemanticConvention.GEN_AI_OPERATION_TYPE_IMAGE} {request_model}"

        with tracer.start_as_current_span(span_name, kind=SpanKind.CLIENT) as span:
            start_time = time.time()
            set_openai_request_span_attributes(
                span,
                SemanticConvention.GEN_AI_OPERATION_TYPE_IMAGE,
                server_address,
                server_port,
                request_model,
                environment,
                application_name,
                False,
                version,
            )
            try:
                response = await wrapped(*args, **kwargs)
            except Exception as e:
                set_span_error_type(span, e)
                raise
            end_time = time.time()

            try:
                response = process_image_response(
                    response=response,
                    request_model=request_model,
                    pricing_info=pricing_info,
                    server_port=server_port,
                    server_address=server_address,
                    environment=environment,
                    application_name=application_name,
                    metrics=metrics,
                    start_time=start_time,
                    end_time=end_time,
                    span=span,
                    capture_message_content=capture_message_content,
                    disable_metrics=disable_metrics,
                    version=version,
                    event_provider=event_provider,
                    **kwargs,
                )

            except Exception as e:
                handle_exception(span, e)

            return response

    return wrapper


def async_moderation(
    version,
    environment,
    application_name,
    tracer,
    pricing_info,
    capture_message_content,
    metrics,
    disable_metrics,
    event_provider=None,
):
    """
    Generates a telemetry wrapper for OpenAI async moderation.
    """

    async def wrapper(wrapped, instance, args, kwargs):
        server_address, server_port = set_server_address_and_port(
            instance, "api.openai.com", 443
        )
        request_model = kwargs.get("model", "omni-moderation-latest")

        span_name = (
            f"{SemanticConvention.GEN_AI_OPERATION_TYPE_MODERATION} {request_model}"
        )

        with tracer.start_as_current_span(span_name, kind=SpanKind.CLIENT) as span:
            start_time = time.time()
            set_openai_request_span_attributes(
                span,
                SemanticConvention.GEN_AI_OPERATION_TYPE_MODERATION,
                server_address,
                server_port,
                request_model,
                environment,
                application_name,
                False,
                version,
            )
            try:
                response = await wrapped(*args, **kwargs)
            except Exception as e:
                set_span_error_type(span, e)
                raise
            end_time = time.time()

            try:
                response = process_moderation_response(
                    response=response,
                    request_model=request_model,
                    server_port=server_port,
                    server_address=server_address,
                    environment=environment,
                    application_name=application_name,
                    metrics=metrics,
                    start_time=start_time,
                    end_time=end_time,
                    span=span,
                    capture_message_content=capture_message_content,
                    disable_metrics=disable_metrics,
                    version=version,
                    event_provider=event_provider,
                    **kwargs,
                )

            except Exception as e:
                handle_exception(span, e)

            return response

    return wrapper


def _make_async_lightweight_wrapper(
    span_prefix, operation_type, default_model="unknown"
):
    """Factory for creating lightweight async wrappers for infrastructure APIs."""

    def outer(
        version,
        environment,
        application_name,
        tracer,
        pricing_info,
        capture_message_content,
        metrics,
        disable_metrics,
        event_provider=None,
    ):
        async def wrapper(wrapped, instance, args, kwargs):
            server_address, server_port = set_server_address_and_port(
                instance, "api.openai.com", 443
            )
            request_model = kwargs.get("model", default_model)
            span_name = f"{span_prefix} {request_model}"

            with tracer.start_as_current_span(span_name, kind=SpanKind.CLIENT) as span:
                start_time = time.time()
                set_openai_request_span_attributes(
                    span,
                    operation_type,
                    server_address,
                    server_port,
                    request_model,
                    environment,
                    application_name,
                    False,
                    version,
                )
                try:
                    response = await wrapped(*args, **kwargs)
                except Exception as e:
                    set_span_error_type(span, e)
                    raise
                end_time = time.time()

                try:
                    response = process_lightweight_response(
                        response=response,
                        operation_type=operation_type,
                        request_model=request_model,
                        server_port=server_port,
                        server_address=server_address,
                        environment=environment,
                        application_name=application_name,
                        metrics=metrics,
                        start_time=start_time,
                        end_time=end_time,
                        span=span,
                        disable_metrics=disable_metrics,
                        version=version,
                        **kwargs,
                    )
                except Exception as e:
                    handle_exception(span, e)

                return response

        return wrapper

    return outer


# Responses API extras
async_responses_retrieve = _make_async_lightweight_wrapper(
    "responses.retrieve", SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT, "gpt-4o"
)
async_responses_cancel = _make_async_lightweight_wrapper(
    "responses.cancel", SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT, "gpt-4o"
)
async_responses_token_count = _make_async_lightweight_wrapper(
    "responses.token_count", SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT, "gpt-4o"
)

# Chat messages
async_chat_messages_list = _make_async_lightweight_wrapper(
    "chat.messages.list", SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT, "gpt-4o"
)

# Batch
async_batch_create = _make_async_lightweight_wrapper(
    "batch.create", SemanticConvention.GEN_AI_OPERATION_TYPE_BATCH
)
async_batch_retrieve = _make_async_lightweight_wrapper(
    "batch.retrieve", SemanticConvention.GEN_AI_OPERATION_TYPE_BATCH
)
async_batch_list = _make_async_lightweight_wrapper(
    "batch.list", SemanticConvention.GEN_AI_OPERATION_TYPE_BATCH
)
async_batch_cancel = _make_async_lightweight_wrapper(
    "batch.cancel", SemanticConvention.GEN_AI_OPERATION_TYPE_BATCH
)

# Fine-tuning
async_fine_tuning_create = _make_async_lightweight_wrapper(
    "fine_tuning.create", SemanticConvention.GEN_AI_OPERATION_TYPE_FINE_TUNING
)
async_fine_tuning_retrieve = _make_async_lightweight_wrapper(
    "fine_tuning.retrieve", SemanticConvention.GEN_AI_OPERATION_TYPE_FINE_TUNING
)
async_fine_tuning_list = _make_async_lightweight_wrapper(
    "fine_tuning.list", SemanticConvention.GEN_AI_OPERATION_TYPE_FINE_TUNING
)
async_fine_tuning_cancel = _make_async_lightweight_wrapper(
    "fine_tuning.cancel", SemanticConvention.GEN_AI_OPERATION_TYPE_FINE_TUNING
)

# Vector stores
async_vector_store_create = _make_async_lightweight_wrapper(
    "vector_store.create", SemanticConvention.GEN_AI_OPERATION_TYPE_VECTORDB
)
async_vector_store_retrieve = _make_async_lightweight_wrapper(
    "vector_store.retrieve", SemanticConvention.GEN_AI_OPERATION_TYPE_VECTORDB
)
async_vector_store_update = _make_async_lightweight_wrapper(
    "vector_store.update", SemanticConvention.GEN_AI_OPERATION_TYPE_VECTORDB
)
async_vector_store_delete = _make_async_lightweight_wrapper(
    "vector_store.delete", SemanticConvention.GEN_AI_OPERATION_TYPE_VECTORDB
)
async_vector_store_list = _make_async_lightweight_wrapper(
    "vector_store.list", SemanticConvention.GEN_AI_OPERATION_TYPE_VECTORDB
)
async_vector_store_search = _make_async_lightweight_wrapper(
    "vector_store.search", SemanticConvention.GEN_AI_OPERATION_TYPE_VECTORDB
)

# Files
async_file_create = _make_async_lightweight_wrapper(
    "file.create", SemanticConvention.GEN_AI_OPERATION_TYPE_FILE
)
async_file_retrieve = _make_async_lightweight_wrapper(
    "file.retrieve", SemanticConvention.GEN_AI_OPERATION_TYPE_FILE
)
async_file_delete = _make_async_lightweight_wrapper(
    "file.delete", SemanticConvention.GEN_AI_OPERATION_TYPE_FILE
)
async_file_content = _make_async_lightweight_wrapper(
    "file.content", SemanticConvention.GEN_AI_OPERATION_TYPE_FILE
)

# Video
async_video_create = _make_async_lightweight_wrapper(
    "video.create", SemanticConvention.GEN_AI_OPERATION_TYPE_VIDEO, "sora-2"
)
async_video_retrieve = _make_async_lightweight_wrapper(
    "video.retrieve", SemanticConvention.GEN_AI_OPERATION_TYPE_VIDEO, "sora-2"
)
async_video_list = _make_async_lightweight_wrapper(
    "video.list", SemanticConvention.GEN_AI_OPERATION_TYPE_VIDEO, "sora-2"
)
async_video_delete = _make_async_lightweight_wrapper(
    "video.delete", SemanticConvention.GEN_AI_OPERATION_TYPE_VIDEO, "sora-2"
)
async_video_edit_op = _make_async_lightweight_wrapper(
    "video.edit", SemanticConvention.GEN_AI_OPERATION_TYPE_VIDEO, "sora-2"
)
async_video_extend = _make_async_lightweight_wrapper(
    "video.extend", SemanticConvention.GEN_AI_OPERATION_TYPE_VIDEO, "sora-2"
)
async_video_remix = _make_async_lightweight_wrapper(
    "video.remix", SemanticConvention.GEN_AI_OPERATION_TYPE_VIDEO, "sora-2"
)

# Conversations
async_conversation_create = _make_async_lightweight_wrapper(
    "conversation.create", SemanticConvention.GEN_AI_OPERATION_TYPE_CONVERSATION
)
async_conversation_retrieve = _make_async_lightweight_wrapper(
    "conversation.retrieve", SemanticConvention.GEN_AI_OPERATION_TYPE_CONVERSATION
)
async_conversation_update = _make_async_lightweight_wrapper(
    "conversation.update", SemanticConvention.GEN_AI_OPERATION_TYPE_CONVERSATION
)
async_conversation_delete = _make_async_lightweight_wrapper(
    "conversation.delete", SemanticConvention.GEN_AI_OPERATION_TYPE_CONVERSATION
)
async_conversation_item_create = _make_async_lightweight_wrapper(
    "conversation.item.create", SemanticConvention.GEN_AI_OPERATION_TYPE_CONVERSATION
)
async_conversation_item_list = _make_async_lightweight_wrapper(
    "conversation.item.list", SemanticConvention.GEN_AI_OPERATION_TYPE_CONVERSATION
)
async_conversation_item_retrieve = _make_async_lightweight_wrapper(
    "conversation.item.retrieve", SemanticConvention.GEN_AI_OPERATION_TYPE_CONVERSATION
)
async_conversation_item_delete = _make_async_lightweight_wrapper(
    "conversation.item.delete", SemanticConvention.GEN_AI_OPERATION_TYPE_CONVERSATION
)

# Realtime
async_realtime_session_create = _make_async_lightweight_wrapper(
    "realtime.session",
    SemanticConvention.GEN_AI_OPERATION_TYPE_REALTIME,
    "gpt-4o-realtime-preview",
)
