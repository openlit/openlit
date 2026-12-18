"""
Module for monitoring Anthropic API calls.
"""

import asyncio
from contextlib import aclosing
import inspect
import json
import time
from opentelemetry import trace as trace_api, context as context_api
from opentelemetry.trace import SpanKind
from openlit.__helpers import (
    handle_exception,
    set_server_address_and_port,
    record_completion_metrics,
    is_framework_llm_active,
    safe_detach,
)
from openlit.instrumentation.anthropic.utils import (
    normalize_system_blocks,
    process_chunk,
    process_chat_response,
    process_streaming_chat_response,
    set_anthropic_request_span_attributes,
)
from openlit.semcov import SemanticConvention


def _trace_raw_response(response, finish):
    """Observe a Messages body only when the caller reads or closes it."""
    original_read = response.read
    original_parse = response.parse
    original_close = response.close
    iterators = {
        name: getattr(response, name)
        for name in ("iter_bytes", "iter_text", "iter_lines")
        if hasattr(response, name)
    }
    body = None
    finished = False

    def finish_once(message=None, error=None):
        nonlocal finished
        if not finished:
            finished = True
            response.read = original_read
            response.parse = original_parse
            response.close = original_close
            for name, iterator in iterators.items():
                setattr(response, name, iterator)
            finish(message, error)

    def finish_buffered():
        if finished:
            return
        if body is None:
            finish_once()
            return
        try:
            message = json.loads(body)
        except (ValueError, RecursionError) as error:
            finish_once(error=error)
        else:
            finish_once(message)

    async def read():
        nonlocal body
        try:
            body = await original_read()
        except BaseException as error:
            finish_once(error=error)
            raise
        return body

    async def parse(*args, **kwargs):
        try:
            message = await original_parse(*args, **kwargs)
        except BaseException as error:
            finish_once(error=error)
            raise
        if kwargs.get("to") is None:
            finish_once(message)
        else:
            # A caller may ask for a custom type containing only part of the Message.
            finish_buffered()
        return message

    async def close():
        try:
            return await original_close()
        except BaseException as error:
            finish_once(error=error)
            raise
        finally:
            finish_buffered()

    def trace_iterator(iterator):
        async def iterate(*args, **kwargs):
            try:
                async with aclosing(iterator(*args, **kwargs)) as chunks:
                    async for chunk in chunks:
                        yield chunk
            except (Exception, asyncio.CancelledError) as error:
                finish_once(error=error)
                raise

        return iterate

    for name, iterator in iterators.items():
        setattr(response, name, trace_iterator(iterator))
    response.read = read
    response.parse = parse
    response.close = close


def async_messages(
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
    Generates a telemetry wrapper for Anthropic AsyncMessages.create calls.
    """

    class TracedAsyncStream:  # pylint: disable=too-many-instance-attributes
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
            self._input_tokens = 0
            self._output_tokens = 0
            self._cache_read_input_tokens = 0
            self._cache_creation_input_tokens = 0
            self._tool_calls_by_index = {}
            self._tool_calls = None
            self._response_role = ""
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
            self._parsed_stream = None

        async def __aenter__(self):
            await self.__wrapped__.__aenter__()
            return self

        async def __aexit__(self, exc_type, exc_value, traceback):
            try:
                await self.__wrapped__.__aexit__(exc_type, exc_value, traceback)
            finally:
                # Finalize on every exit: breaking out of the async loop, or
                # an exception propagating through the async with-block,
                # never hits StopAsyncIteration, so the span would leak. Pass
                # the exception so the span records ERROR status and error.type.
                self._finalize_streaming_span(exc_value if exc_type else None)

        def __aiter__(self):
            return self

        @property
        def __class__(self):
            """Report the wrapped SDK stream class to keep isinstance() checks working (#1704)."""
            return self.__wrapped__.__class__

        def parse(self, *args, **kwargs):
            """Trace the stream that a raw response parses into.

            `with_raw_response` and `with_streaming_response` return the SDK's
            response object, and the caller reads the events from `parse()`,
            which bypasses `__anext__` here. Wrap that stream with the same span.
            The legacy raw response of older SDKs parses synchronously.
            """
            try:
                parsed = self.__wrapped__.parse(*args, **kwargs)
            except BaseException as e:
                self._fail_streaming_span(e)
                raise
            if inspect.isawaitable(parsed):

                async def traced_parse():
                    try:
                        result = await parsed
                    except BaseException as e:
                        self._fail_streaming_span(e)
                        raise
                    return self._trace_parsed(result)

                return traced_parse()
            return self._trace_parsed(parsed)

        def _trace_parsed(self, parsed):
            if not hasattr(parsed, "__anext__"):
                return parsed
            if self._parsed_stream is None:
                self._parsed_stream = TracedAsyncStream(
                    parsed,
                    self._span,
                    self._span_name,
                    self._kwargs,
                    self._server_address,
                    self._server_port,
                    self._event_provider,
                )
                self._parsed_stream._start_time = self._start_time
            return self._parsed_stream

        def __getattr__(self, name):
            """Delegate attribute access to the wrapped object."""
            return getattr(self.__wrapped__, name)

        async def __anext__(self):
            try:
                chunk = await self.__wrapped__.__anext__()
                process_chunk(self, chunk)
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

        def _finalize_streaming_span(self, error=None):
            """Complete and end the span exactly once (see the sync twin)."""
            if self._parsed_stream is not None:
                self._parsed_stream._finalize_streaming_span(error)
                return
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

        async def close(self):
            """Close the wrapped stream and finalize the span if not ended.

            anthropic's AsyncStream names this `close`, not `aclose`, so the
            override has to match or it is never reached.
            """
            try:
                await self.__wrapped__.close()
            finally:
                self._finalize_streaming_span()

    async def wrapper(wrapped, instance, args, kwargs):
        """
        Wraps the Anthropic AsyncMessages.create call.
        """

        if is_framework_llm_active():
            return await wrapped(*args, **kwargs)

        normalize_system_blocks(kwargs)

        streaming = kwargs.get("stream", False)
        server_address, server_port = set_server_address_and_port(
            instance, "api.anthropic.com", 443
        )
        request_model = kwargs.get("model", "claude-3-5-sonnet-latest")

        span_name = f"{SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT} {request_model}"

        # pylint: disable=no-else-return
        if streaming:
            span = tracer.start_span(span_name, kind=SpanKind.CLIENT)
            start_time = time.time()
            set_anthropic_request_span_attributes(
                span,
                server_address,
                server_port,
                request_model,
                environment,
                application_name,
                True,
                version,
                kwargs,
            )
            ctx = trace_api.set_span_in_context(span)
            token = context_api.attach(ctx)
            attaching_task = asyncio.current_task()
            try:
                awaited_wrapped = await wrapped(*args, **kwargs)
            except Exception as e:
                handle_exception(span, e)
                if not disable_metrics and metrics:
                    record_completion_metrics(
                        metrics,
                        SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
                        SemanticConvention.GEN_AI_SYSTEM_ANTHROPIC,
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
                safe_detach(token, attaching_task)
                span.end()
                raise
            safe_detach(token, attaching_task)

            return TracedAsyncStream(
                awaited_wrapped,
                span,
                span_name,
                kwargs,
                server_address,
                server_port,
                event_provider,
            )

        span = tracer.start_span(span_name, kind=SpanKind.CLIENT)
        start_time = time.time()

        # OpenTelemetry decorates use_span with its sync/async context manager.
        # pylint: disable=not-context-manager
        def finish(message=None, error=None):
            with trace_api.use_span(
                span,
                end_on_exit=True,
                record_exception=False,
                set_status_on_exception=False,
            ):
                if message is not None:
                    try:
                        process_chat_response(
                            response=message,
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
                        return
                    except Exception as exc:
                        error = exc

                if error is not None:
                    handle_exception(span, error)
                if not disable_metrics and metrics:
                    record_completion_metrics(
                        metrics,
                        SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
                        SemanticConvention.GEN_AI_SYSTEM_ANTHROPIC,
                        server_address,
                        server_port,
                        request_model,
                        "unknown",
                        environment,
                        application_name,
                        start_time,
                        time.time(),
                        None,
                        None,
                        0 if error is not None else None,
                        None,
                        None,
                        error_type=type(error).__name__ if error is not None else None,
                    )

        with trace_api.use_span(
            span, record_exception=False, set_status_on_exception=False
        ):
            try:
                set_anthropic_request_span_attributes(
                    span,
                    server_address,
                    server_port,
                    request_model,
                    environment,
                    application_name,
                    False,
                    version,
                    kwargs,
                )
                response = await wrapped(*args, **kwargs)
            except BaseException as error:
                finish(error=error)
                raise

        if all(
            inspect.iscoroutinefunction(getattr(response, method, None))
            for method in ("read", "parse", "close")
        ):
            # The SDK's async raw response defers reading until parse/read/text/json.
            _trace_raw_response(response, finish)
        else:
            finish(response)
        return response

    return wrapper


def async_messages_stream(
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
    Generates a telemetry wrapper for Anthropic AsyncMessages.stream calls.
    """

    class TracedAsyncMessageStream:
        """
        Wrapper for Anthropic Async MessageStream to collect telemetry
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
            self._input_tokens = 0
            self._output_tokens = 0
            self._cache_read_input_tokens = 0
            self._cache_creation_input_tokens = 0
            self._tool_calls_by_index = {}
            self._tool_calls = None
            self._response_role = ""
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

        def __aiter__(self):
            return self

        @property
        def __class__(self):
            """Report the wrapped SDK stream class to keep isinstance() checks working (#1704)."""
            return self.__wrapped__.__class__

        def __getattr__(self, name):
            """Delegate attribute access to the wrapped stream object."""
            if name == "text_stream":
                return self._instrumented_text_stream
            if name == "get_final_message":
                return self._instrumented_get_final_message
            if name == "until_done":
                return self._instrumented_until_done
            return getattr(self.__wrapped__, name)

        async def _instrumented_get_final_message(self):
            """Awaits stream completion via proxy then returns the final message."""
            async for _ in self:
                pass
            original_get_final_message = getattr(self.__wrapped__, "get_final_message")
            return await original_get_final_message()

        @property
        def _instrumented_text_stream(self):
            """Async generator that processes chunks through our proxy."""

            async def text_generator():
                async for event in self:
                    if (
                        hasattr(event, "delta")
                        and hasattr(event.delta, "type")
                        and event.delta.type == "text_delta"
                        and hasattr(event.delta, "text")
                    ):
                        yield event.delta.text

            return text_generator()

        async def _instrumented_until_done(self):
            """Ensures the async span is closed by draining the stream."""
            async for _ in self:
                pass

        async def __anext__(self):
            try:
                chunk = await self.__wrapped__.__anext__()
                process_chunk(self, chunk)
                return chunk
            except StopAsyncIteration:
                self._finalize_streaming_span()
                raise

        def _finalize_streaming_span(self):
            """Complete and end the span exactly once (see the sync twin)."""
            if self._streaming_response_processed:
                return
            self._streaming_response_processed = True
            try:
                with self._span:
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
                handle_exception(self._span, e)

        async def close(self):
            """Close the wrapped stream and finalize the span if not ended.

            anthropic's AsyncMessageStream names this `close`, not `aclose`,
            so the override has to match or it is never reached.
            """
            try:
                await self.__wrapped__.close()
            finally:
                self._finalize_streaming_span()

    class TracedAsyncMessageStreamManager:
        """
        Wrapper for Anthropic AsyncMessageStreamManager to instrument the 'async with' block.
        """

        def __init__(
            self,
            original_manager,
            span,
            span_name,
            kwargs,
            server_address,
            server_port,
            event_provider=None,
        ):
            self._original_manager = original_manager
            self._span = span
            self._span_name = span_name
            self._kwargs = kwargs
            self._server_address = server_address
            self._server_port = server_port
            self._event_provider = event_provider
            self._token = None
            self._traced_stream = None
            self._attaching_task = None

        async def __aenter__(self):
            """
            Attaches the span context and enters the original async stream manager.
            """
            ctx = trace_api.set_span_in_context(self._span)
            self._token = context_api.attach(ctx)
            self._attaching_task = asyncio.current_task()

            try:
                stream = await self._original_manager.__aenter__()
            except Exception as e:
                # The request failed before the stream opened: Python never
                # calls __aexit__, so detach and end the span here or it leaks
                # and later calls nest under the failed one (#1765).
                if self._token:
                    safe_detach(self._token, self._attaching_task)
                    self._token = None
                handle_exception(self._span, e)
                if self._span.is_recording():
                    self._span.end()
                raise

            self._traced_stream = TracedAsyncMessageStream(
                stream,
                self._span,
                self._span_name,
                self._kwargs,
                self._server_address,
                self._server_port,
                self._event_provider,
            )
            return self._traced_stream

        async def __aexit__(self, exc_type, exc_val, exc_tb):
            """
            Detaches context and handles exceptions occurring inside the 'async with' block.
            """
            if self._token:
                safe_detach(self._token, self._attaching_task)
                self._token = None
                self._attaching_task = None

            if exc_type:
                handle_exception(self._span, exc_val)
                if self._span.is_recording():
                    self._span.end()
            else:
                # Early exit from the `async with` block: __anext__ never hit
                # StopAsyncIteration, so finalize the span here or it is
                # never exported (#1454).
                if self._traced_stream is not None:
                    self._traced_stream._finalize_streaming_span()

            return await self._original_manager.__aexit__(exc_type, exc_val, exc_tb)

        @property
        def __class__(self):
            """Report the wrapped manager class to keep isinstance() checks working (#1704)."""
            return type(self._original_manager)

        def __getattr__(self, name):
            """Delegate attribute access to the original manager."""
            return getattr(self._original_manager, name)

    def wrapper(wrapped, instance, args, kwargs):
        """
        Intercepts the Anthropic async_messages.stream call to inject telemetry.
        """

        if is_framework_llm_active():
            return wrapped(*args, **kwargs)

        normalize_system_blocks(kwargs)

        server_address, server_port = set_server_address_and_port(
            instance, "api.anthropic.com", 443
        )
        request_model = kwargs.get("model", "claude-3-5-sonnet-latest")
        span_name = f"{SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT} {request_model}"

        span = tracer.start_span(span_name, kind=SpanKind.CLIENT)

        try:
            original_manager = wrapped(*args, **kwargs)
        except Exception as e:
            handle_exception(span, e)
            span.end()
            raise

        return TracedAsyncMessageStreamManager(
            original_manager,
            span,
            span_name,
            kwargs,
            server_address,
            server_port,
            event_provider,
        )

    return wrapper
