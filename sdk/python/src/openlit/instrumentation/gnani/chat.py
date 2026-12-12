"""Observe Evon through the OpenAI chat resource shared by both Python clients."""

import json
from inspect import iscoroutinefunction
from math import isfinite
from functools import wraps
from weakref import finalize

from openlit.__helpers import (
    get_chat_model_cost,
    truncate_message_content,
    is_framework_llm_active,
    set_server_address_and_port,
)
from openlit.instrumentation.gnani._span import GnaniSpan
from openlit.instrumentation.openai.utils import (
    build_input_messages,
    build_output_messages,
)
from openlit.semcov import SemanticConvention as S


class EvonCall:
    """Read provider metadata without retaining reasoning or changing request parameters."""

    def __init__(self, tracer, version, instance, request, settings):
        self.span = GnaniSpan(
            tracer,
            version,
            "chat",
            request.get("model"),
            "sse" if request.get("stream") else "rest",
            str(instance._client.base_url),
            settings=settings,
        )
        self.text = []
        self.tools = {}
        self.cost = None
        self.reason = None
        self.span.put(
            S.GEN_AI_REQUEST_REASONING_EFFORT, request.get("reasoning_effort")
        )
        for attr, key in (
            (S.GEN_AI_REQUEST_TEMPERATURE, "temperature"),
            (S.GEN_AI_REQUEST_TOP_P, "top_p"),
            (S.GEN_AI_REQUEST_MAX_TOKENS, "max_tokens"),
        ):
            self.span.put(attr, request.get(key))
        messages = request.get("messages")
        # An application may supply a one-shot iterator. Only inspect concrete lists.
        if self.span.capture and isinstance(messages, (list, tuple)):
            self.messages(S.GEN_AI_INPUT_MESSAGES, build_input_messages(messages))

    def messages(self, key, messages):
        """Only the selected OpenTelemetry text/tool parts are serialized."""
        self.span.put(
            key, json.dumps(truncate_message_content(messages), ensure_ascii=False)
        )

    def observe(self, result):
        """Usage can arrive after the final choice in a standalone SSE chunk."""
        self.span.put(S.GEN_AI_RESPONSE_ID, getattr(result, "id", None))
        self.span.put(S.GEN_AI_RESPONSE_MODEL, getattr(result, "model", None))
        usage = getattr(result, "usage", None)
        if usage is not None:
            inputs, outputs = usage.prompt_tokens, usage.completion_tokens
            self.span.put(S.GEN_AI_USAGE_INPUT_TOKENS, inputs)
            self.span.put(S.GEN_AI_USAGE_OUTPUT_TOKENS, outputs)
            cached = getattr(
                getattr(usage, "prompt_tokens_details", None), "cached_tokens", None
            )
            self.span.put(S.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS, cached)
            self.span.put(
                S.GEN_AI_USAGE_REASONING_OUTPUT_TOKENS,
                getattr(
                    getattr(usage, "completion_tokens_details", None),
                    "reasoning_tokens",
                    None,
                ),
            )
            pricing = self.span.pricing
            table = pricing.get("chat") if isinstance(pricing, dict) else None
            rate = table.get(self.span.model) if isinstance(table, dict) else None
            if (
                isinstance(rate, dict)
                and inputs is not None
                and outputs is not None
                and all(
                    isinstance(value, (int, float))
                    and not isinstance(value, bool)
                    and isfinite(value)
                    and value >= 0
                    for value in (
                        rate.get("promptPrice"),
                        rate.get("completionPrice"),
                        rate.get("cacheReadPrice", 0),
                    )
                )
            ):
                self.cost = get_chat_model_cost(
                    self.span.model,
                    self.span.pricing,
                    inputs,
                    outputs,
                    cache_read_tokens=cached or 0,
                    prompt_tokens_include_cache=True,
                )
        for choice in getattr(result, "choices", ()) or ():
            message = getattr(choice, "delta", None) or getattr(choice, "message", None)
            if message is None:
                continue
            if self.span.attrs["gen_ai.request.is_stream"]:
                self.span.chunk()
            if choice.finish_reason:
                self.reason = choice.finish_reason
                self.span.put(S.GEN_AI_RESPONSE_FINISH_REASON, [self.reason])
            if self.span.capture and message.content:
                self.text.append(message.content)
            for pos, tool in enumerate(message.tool_calls or ()):
                index = (choice.index, getattr(tool, "index", pos))
                item = self.tools.setdefault(
                    index, {"function": {"name": "", "arguments": ""}}
                )
                if self.span.capture:
                    if tool.id:
                        item["id"] = tool.id
                    if tool.function:
                        item["function"]["name"] += tool.function.name or ""
                        item["function"]["arguments"] += tool.function.arguments or ""

    def end(self, error=None):
        """Export at most once, including when the caller closes without reading."""
        if not self.span.ended:
            if self.tools:
                self.span.put("gnani.response.tool_calls", len(self.tools))
            if self.span.capture and (self.text or self.tools):
                self.messages(
                    S.GEN_AI_OUTPUT_MESSAGES,
                    build_output_messages(
                        "".join(self.text), self.reason, list(self.tools.values())
                    ),
                )
            self.span.finish(error=error, cost=self.cost)

    def result(self, result, streaming, asynchronous=False):
        """Keep the SDK's Stream, context manager, response and close methods intact."""
        # Raw response helpers defer parsing to the application. Do not read the body here.
        if callable(getattr(result, "parse", None)) and hasattr(
            result, "http_response"
        ):
            abandoned = finalize(result, self.end)
            parsed = False

            def after(value):
                nonlocal parsed
                if not parsed:
                    parsed = True
                    abandoned.detach()
                    self.result(value, streaming, asynchronous)
                return value

            result.parse = self.after(result.parse, after)
            if hasattr(result, "close"):
                result.close = self.after(
                    result.close, lambda value: self.end() or value
                )
            return result
        if not streaming or not hasattr(result, "_iterator"):
            self.observe(result)
            self.end()
            return result
        iterator = result._iterator
        result.close = self.after(result.close, lambda value: self.end() or value)
        finalize(result, self.end)
        if asynchronous:

            async def read():
                try:
                    async for item in iterator:
                        self.observe(item)
                        yield item
                except Exception as error:
                    self.end(error)
                    raise
                finally:
                    self.end()

            result._iterator = read()
        else:

            def read_sync():
                try:
                    for item in iterator:
                        self.observe(item)
                        yield item
                except Exception as error:
                    self.end(error)
                    raise
                finally:
                    self.end()

            result._iterator = read_sync()
        return result

    def after(self, method, observe):
        """Observe lazy sync/async operations at the same point as the native caller."""
        if iscoroutinefunction(method):

            @wraps(method)
            async def run_async(*args, **kwargs):
                try:
                    return observe(await method(*args, **kwargs))
                except BaseException as error:
                    self.end(error)
                    raise

            return run_async

        @wraps(method)
        def run(*args, **kwargs):
            try:
                return observe(method(*args, **kwargs))
            except BaseException as error:
                self.end(error)
                raise

        return run


def route_chat(openai_wrapper, tracer, version, settings, *, asynchronous=False):
    """Select the provider from the actual client, leaving all other OpenAI behavior intact."""

    def dispatch(wrapped, instance, args, request):
        address, _ = set_server_address_and_port(instance, "api.openai.com", 443)
        if address != "api.vachana.ai":
            if settings.get("gnani_only"):
                return None, lambda: wrapped(*args, **request)
            return None, lambda: openai_wrapper(wrapped, instance, args, request)
        call = None
        if settings.get("gnani_enabled", True) and not is_framework_llm_active():
            call = EvonCall(tracer, version, instance, request, settings)
        return call, lambda: wrapped(*args, **request)

    def sync_call(wrapped, instance, args, kwargs):
        call, invoke = dispatch(wrapped, instance, args, kwargs)
        if call is None:
            return invoke()
        try:
            with call.span.active():
                result = invoke()
            return call.result(result, kwargs.get("stream"))
        except BaseException as error:
            call.end(error)
            raise

    async def async_call(wrapped, instance, args, kwargs):
        call, invoke = dispatch(wrapped, instance, args, kwargs)
        if call is None:
            return await invoke()
        try:
            with call.span.active():
                result = await invoke()
            return call.result(result, kwargs.get("stream"), asynchronous=True)
        except BaseException as error:
            call.end(error)
            raise

    return async_call if asynchronous else sync_call
