"""Inference events report the effective request max_tokens limit."""

from types import SimpleNamespace
from unittest.mock import MagicMock

from openai.types.chat import ChatCompletion
from openai.types.responses import Response
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from openlit._config import OpenlitConfig
from openlit.instrumentation.openai.openai import chat_completions, responses
from openlit.semcov import SemanticConvention


def _wrapper(factory, event_provider):
    OpenlitConfig.reset_to_defaults()
    exporter = InMemorySpanExporter()
    tracer_provider = TracerProvider()
    tracer_provider.add_span_processor(SimpleSpanProcessor(exporter))
    return factory(
        version="test-version",
        environment="test-env",
        application_name="test-app",
        tracer=tracer_provider.get_tracer("test-openai-event-max-tokens"),
        pricing_info={},
        capture_message_content=False,
        metrics=None,
        disable_metrics=True,
        event_provider=event_provider,
    )


def _returning(response):
    return lambda *_args, **_kwargs: response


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
        usage={"prompt_tokens": 3, "completion_tokens": 1, "total_tokens": 4},
    )


def _responses_response():
    return Response.construct(
        id="resp_1",
        model="gpt-4o-mini",
        status="completed",
        output=[],
        usage={"input_tokens": 3, "output_tokens": 1, "total_tokens": 4},
    )


def _event_attrs(events):
    return events.emit.call_args[0][0].attributes


def test_openai_chat_event_maps_all_limit_aliases():
    """Every max-token alias reaches chat inference-event attributes."""
    for key in ("max_tokens", "max_output_tokens", "max_completion_tokens"):
        events = MagicMock()
        wrapper = _wrapper(chat_completions, events)
        wrapper(
            _returning(_chat_completion()),
            _openai_instance(),
            [],
            {
                "model": "gpt-4o-mini",
                "messages": [{"role": "user", "content": "ping"}],
                key: 64,
            },
        )
        assert (
            _event_attrs(events)[SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS] == 64
        )


def test_openai_responses_event_maps_all_limit_aliases():
    """Every max-token alias reaches Responses inference-event attributes."""
    for key in ("max_output_tokens", "max_tokens", "max_completion_tokens"):
        events = MagicMock()
        wrapper = _wrapper(responses, events)
        wrapper(
            _returning(_responses_response()),
            _openai_instance(),
            [],
            {"model": "gpt-4o-mini", "input": "ping", key: 32},
        )
        assert (
            _event_attrs(events)[SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS] == 32
        )


def test_openai_events_omit_unset_max_tokens():
    """Omitted max-token limits stay absent from inference events."""
    chat_events = MagicMock()
    _wrapper(chat_completions, chat_events)(
        _returning(_chat_completion()),
        _openai_instance(),
        [],
        {
            "model": "gpt-4o-mini",
            "messages": [{"role": "user", "content": "ping"}],
        },
    )
    assert SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS not in _event_attrs(chat_events)

    responses_events = MagicMock()
    _wrapper(responses, responses_events)(
        _returning(_responses_response()),
        _openai_instance(),
        [],
        {"model": "gpt-4o-mini", "input": "ping"},
    )
    assert (
        SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS
        not in _event_attrs(responses_events)
    )
