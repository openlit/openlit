"""Estimated token counts must be distinguishable from provider-reported ones.

Without ``stream_options={"include_usage": True}`` a streamed OpenAI call has
no usage object; OpenLIT falls back to ``ceil(len(text) / 2)``. Those numbers
are still recorded, but ``gen_ai.usage.{input,output}_tokens.reported`` is
false so backends can exclude them from billing.
"""

from types import SimpleNamespace

from openai.types.chat import ChatCompletion
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from openlit._config import OpenlitConfig
from openlit.instrumentation.openai.openai import chat_completions
from openlit.semcov import SemanticConvention

_KWARGS = {
    "model": "gpt-4o-mini",
    "messages": [{"role": "user", "content": "ping"}],
}


def _wrapper(tracer):
    return chat_completions(
        version="test-version",
        environment="test-env",
        application_name="test-app",
        tracer=tracer,
        pricing_info={},
        capture_message_content=False,
        metrics=None,
        disable_metrics=True,
    )


def _returning(response):
    def fake_create(*_args, **_kwargs):
        return response

    return fake_create


def _openai_instance():
    return SimpleNamespace(_client=SimpleNamespace(base_url="http://localhost:11434/v1"))


def _chat_completion(usage):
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
        usage=usage,
    )


def _attributes(usage):
    OpenlitConfig.reset_to_defaults()
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    tracer = provider.get_tracer("test-estimated-usage")

    _wrapper(tracer)(
        _returning(_chat_completion(usage)), _openai_instance(), [], _KWARGS
    )
    return exporter.get_finished_spans()[0].attributes


def test_missing_provider_usage_is_flagged_as_not_reported():
    attrs = _attributes(usage=None)

    assert SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS in attrs
    assert attrs[SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS_REPORTED] is False
    assert attrs[SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS_REPORTED] is False


def test_provider_usage_is_flagged_as_reported():
    attrs = _attributes(
        usage={"prompt_tokens": 3, "completion_tokens": 1, "total_tokens": 4}
    )

    assert attrs[SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS] == 3
    assert attrs[SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS_REPORTED] is True
    assert attrs[SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS_REPORTED] is True
