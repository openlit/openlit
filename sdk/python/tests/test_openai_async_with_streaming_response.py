"""``AsyncOpenAI`` ``with_streaming_response`` calls must record the response.

The raw async API response only exposes an async ``parse()``, so the sync
``response_as_dict`` helper skipped it and the span ended up with no output,
an empty finish reason, and zero output tokens.
"""

import asyncio
from types import SimpleNamespace

import pytest
from openai.types.chat import ChatCompletion
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from openlit._config import OpenlitConfig
from openlit.instrumentation.openai.async_openai import async_chat_completions
from openlit.semcov import SemanticConvention

_KWARGS = {
    "model": "gpt-4o-mini",
    "messages": [{"role": "user", "content": "ping"}],
}


class _StreamedResponse:
    """Stand-in for ``AsyncAPIResponse``: only async ``parse()`` is rich."""

    def __init__(self, parsed):
        self._parsed = parsed
        self.parse_calls = 0
        self.closed = False

    async def parse(self):
        self.parse_calls += 1
        return self._parsed

    async def close(self):
        self.closed = True


class _CancelledResponse(_StreamedResponse):
    async def parse(self):
        self.parse_calls += 1
        raise asyncio.CancelledError


def _tracer_and_exporter():
    OpenlitConfig.reset_to_defaults()
    exporter = InMemorySpanExporter()
    tracer_provider = TracerProvider()
    tracer_provider.add_span_processor(SimpleSpanProcessor(exporter))
    return tracer_provider.get_tracer("test-openai-async-streamed-response"), exporter


def _wrapper(tracer, capture_message_content=True):
    return async_chat_completions(
        version="test-version",
        environment="test-env",
        application_name="test-app",
        tracer=tracer,
        pricing_info={},
        capture_message_content=capture_message_content,
        metrics=None,
        disable_metrics=True,
    )


def _returning(response):
    async def fake_create(*_args, **_kwargs):
        return response

    return fake_create


def _openai_instance():
    return SimpleNamespace(_client=SimpleNamespace(base_url="http://localhost:11434/v1"))


def _chat_completion():
    return ChatCompletion.construct(
        id="chatcmpl-1",
        object="chat.completion",
        created=1,
        model="gpt-4o-mini",
        choices=[
            {
                "index": 0,
                "finish_reason": "stop",
                "message": {"role": "assistant", "content": "pong"},
            }
        ],
        usage={"prompt_tokens": 11, "completion_tokens": 5, "total_tokens": 16},
    )


@pytest.mark.asyncio
async def test_async_with_streaming_response_records_parsed_response():
    tracer, exporter = _tracer_and_exporter()
    response = _StreamedResponse(_chat_completion())

    returned = await _wrapper(tracer)(
        _returning(response), _openai_instance(), [], _KWARGS
    )

    assert returned is response, "the caller must still receive the raw response"
    assert response.parse_calls == 0, "the wrapper must not consume the body"
    assert exporter.get_finished_spans() == (), "no span before the caller parses"

    parsed = await returned.parse()

    assert parsed is response._parsed
    assert response.parse_calls == 1
    attrs = exporter.get_finished_spans()[0].attributes
    assert attrs[SemanticConvention.GEN_AI_RESPONSE_ID] == "chatcmpl-1"
    assert attrs[SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS] == 5
    assert attrs[SemanticConvention.GEN_AI_RESPONSE_FINISH_REASON] == ("stop",)
    assert "pong" in attrs[SemanticConvention.GEN_AI_OUTPUT_MESSAGES]

    await returned.parse()
    assert len(exporter.get_finished_spans()) == 1, "parsing twice must not re-record"


def _tool_call_completion():
    return ChatCompletion.construct(
        id="chatcmpl-tool",
        object="chat.completion",
        created=1,
        model="gpt-4o-mini",
        choices=[
            {
                "index": 0,
                "finish_reason": "tool_calls",
                "message": {
                    "role": "assistant",
                    "content": None,
                    "tool_calls": [
                        {
                            "id": "call_1",
                            "type": "function",
                            "function": {
                                "name": "transfer",
                                "arguments": '{"account": "secret-account"}',
                            },
                        }
                    ],
                },
            }
        ],
        usage={"prompt_tokens": 11, "completion_tokens": 5, "total_tokens": 16},
    )


@pytest.mark.asyncio
async def test_tool_arguments_are_not_recorded_without_content_capture():
    tracer, exporter = _tracer_and_exporter()
    response = _StreamedResponse(_tool_call_completion())
    kwargs = {
        **_KWARGS,
        "tools": [
            {
                "type": "function",
                "function": {"name": "transfer", "parameters": {"type": "object"}},
            }
        ],
    }

    returned = await _wrapper(tracer, capture_message_content=False)(
        _returning(response), _openai_instance(), [], kwargs
    )
    await returned.parse()

    attrs = exporter.get_finished_spans()[0].attributes
    assert SemanticConvention.GEN_AI_TOOL_NAME in attrs
    assert SemanticConvention.GEN_AI_TOOL_ARGS not in attrs


@pytest.mark.asyncio
async def test_cancelled_parse_closes_the_raw_response():
    tracer, exporter = _tracer_and_exporter()
    response = _CancelledResponse(None)

    returned = await _wrapper(tracer)(
        _returning(response), _openai_instance(), [], _KWARGS
    )

    with pytest.raises(asyncio.CancelledError):
        await returned.parse()

    assert response.closed
    assert len(exporter.get_finished_spans()) == 1
