"""Request parameters are recorded only when the caller actually sent them.

Provider defaults (temperature 1.0, top_p 1.0, seed 0, empty user, Anthropic
top_k 1.0) are not facts about the request and differ per provider/model.
"""

from types import SimpleNamespace
from unittest.mock import MagicMock

import anthropic
from openai.types.chat import ChatCompletion
from openai.types.responses import Response
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from openlit._config import OpenlitConfig
from openlit.instrumentation.anthropic.anthropic import messages
from openlit.instrumentation.openai.openai import chat_completions, responses
from openlit.semcov import SemanticConvention

_UNSET = (
    SemanticConvention.GEN_AI_REQUEST_TEMPERATURE,
    SemanticConvention.GEN_AI_REQUEST_TOP_P,
    SemanticConvention.GEN_AI_REQUEST_TOP_K,
    SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS,
    SemanticConvention.GEN_AI_REQUEST_STOP_SEQUENCES,
    SemanticConvention.GEN_AI_REQUEST_SEED,
    SemanticConvention.GEN_AI_REQUEST_FREQUENCY_PENALTY,
    SemanticConvention.GEN_AI_REQUEST_PRESENCE_PENALTY,
    SemanticConvention.GEN_AI_REQUEST_USER,
)


def _tracer_and_exporter():
    OpenlitConfig.reset_to_defaults()
    exporter = InMemorySpanExporter()
    tracer_provider = TracerProvider()
    tracer_provider.add_span_processor(SimpleSpanProcessor(exporter))
    return tracer_provider.get_tracer("test-request-params"), exporter


def _wrapper(factory, tracer, event_provider=None):
    return factory(
        version="test-version",
        environment="test-env",
        application_name="test-app",
        tracer=tracer,
        pricing_info={},
        capture_message_content=False,
        metrics=None,
        disable_metrics=True,
        event_provider=event_provider,
    )


def _returning(response):
    def fake_create(*_args, **_kwargs):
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
        usage={"prompt_tokens": 3, "completion_tokens": 1, "total_tokens": 4},
    )


def _chat_span(exporter):
    return exporter.get_finished_spans()[0].attributes


def _responses_span(exporter):
    return exporter.get_finished_spans()[0].attributes


def _anthropic_message():
    return anthropic.types.Message.model_validate(
        {
            "id": "msg_1",
            "type": "message",
            "role": "assistant",
            "model": "claude-3-5-sonnet-latest",
            "content": [{"type": "text", "text": "pong"}],
            "stop_reason": "end_turn",
            "usage": {"input_tokens": 3, "output_tokens": 1},
        }
    )


def test_openai_chat_records_no_default_request_params():
    tracer, exporter = _tracer_and_exporter()
    wrapper = _wrapper(chat_completions, tracer)

    wrapper(
        _returning(_chat_completion()),
        _openai_instance(),
        [],
        {"model": "gpt-4o-mini", "messages": [{"role": "user", "content": "ping"}]},
    )

    attrs = _chat_span(exporter)
    for key in _UNSET:
        assert key not in attrs, f"{key} recorded although the caller did not send it"


def test_openai_chat_records_params_the_caller_sent():
    tracer, exporter = _tracer_and_exporter()
    wrapper = _wrapper(chat_completions, tracer)

    wrapper(
        _returning(_chat_completion()),
        _openai_instance(),
        [],
        {
            "model": "gpt-4o-mini",
            "messages": [{"role": "user", "content": "ping"}],
            "temperature": 0.3,
            "top_p": 0.8,
            "max_tokens": 64,
            "seed": 7,
            "frequency_penalty": 0.2,
            "presence_penalty": 0.1,
            "stop": ["END"],
            "user": "tester",
        },
    )

    attrs = _chat_span(exporter)
    assert attrs[SemanticConvention.GEN_AI_REQUEST_TEMPERATURE] == 0.3
    assert attrs[SemanticConvention.GEN_AI_REQUEST_TOP_P] == 0.8
    assert attrs[SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS] == 64
    assert attrs[SemanticConvention.GEN_AI_REQUEST_SEED] == 7
    assert attrs[SemanticConvention.GEN_AI_REQUEST_FREQUENCY_PENALTY] == 0.2
    assert attrs[SemanticConvention.GEN_AI_REQUEST_PRESENCE_PENALTY] == 0.1
    assert attrs[SemanticConvention.GEN_AI_REQUEST_STOP_SEQUENCES] == ("END",)
    assert attrs[SemanticConvention.GEN_AI_REQUEST_USER] == "tester"


def test_openai_responses_records_no_default_request_params():
    tracer, exporter = _tracer_and_exporter()
    wrapper = _wrapper(responses, tracer)
    response = Response.construct(
        id="resp_1",
        model="gpt-4o-mini",
        status="completed",
        output=[],
        usage={"input_tokens": 3, "output_tokens": 1, "total_tokens": 4},
    )

    wrapper(
        _returning(response),
        _openai_instance(),
        [],
        {"model": "gpt-4o-mini", "input": "ping"},
    )

    attrs = _responses_span(exporter)
    for key in _UNSET:
        assert key not in attrs, f"{key} recorded although the caller did not send it"


def test_anthropic_records_no_default_request_params():
    tracer, exporter = _tracer_and_exporter()
    wrapper = _wrapper(messages, tracer)

    wrapper(
        _returning(_anthropic_message()),
        _openai_instance(),
        [],
        {
            "model": "claude-3-5-sonnet-latest",
            "messages": [{"role": "user", "content": "ping"}],
        },
    )

    attrs = _chat_span(exporter)
    for key in _UNSET:
        assert key not in attrs, f"{key} recorded although the caller did not send it"


def test_anthropic_records_params_the_caller_sent():
    tracer, exporter = _tracer_and_exporter()
    wrapper = _wrapper(messages, tracer)

    wrapper(
        _returning(_anthropic_message()),
        _openai_instance(),
        [],
        {
            "model": "claude-3-5-sonnet-latest",
            "messages": [{"role": "user", "content": "ping"}],
            "max_tokens": 50,
            "temperature": 0.3,
            "top_p": 0.8,
            "top_k": 5,
            "stop_sequences": ["END"],
        },
    )

    attrs = _chat_span(exporter)
    assert attrs[SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS] == 50
    assert attrs[SemanticConvention.GEN_AI_REQUEST_TEMPERATURE] == 0.3
    assert attrs[SemanticConvention.GEN_AI_REQUEST_TOP_P] == 0.8
    assert attrs[SemanticConvention.GEN_AI_REQUEST_TOP_K] == 5
    assert attrs[SemanticConvention.GEN_AI_REQUEST_STOP_SEQUENCES] == ("END",)


def _event_attrs(event_provider):
    return event_provider.emit.call_args[0][0].attributes


def test_openai_chat_event_records_no_default_request_params():
    tracer, exporter = _tracer_and_exporter()
    events = MagicMock()
    wrapper = _wrapper(chat_completions, tracer, events)

    wrapper(
        _returning(_chat_completion()),
        _openai_instance(),
        [],
        {"model": "gpt-4o-mini", "messages": [{"role": "user", "content": "ping"}]},
    )

    attrs = _event_attrs(events)
    for key in _UNSET:
        assert key not in attrs, f"{key} recorded although the caller did not send it"


def test_openai_chat_event_records_params_the_caller_sent():
    tracer, exporter = _tracer_and_exporter()
    events = MagicMock()
    wrapper = _wrapper(chat_completions, tracer, events)

    wrapper(
        _returning(_chat_completion()),
        _openai_instance(),
        [],
        {
            "model": "gpt-4o-mini",
            "messages": [{"role": "user", "content": "ping"}],
            "temperature": 0.3,
            "max_tokens": 64,
            "top_p": 0.8,
        },
    )

    attrs = _event_attrs(events)
    assert attrs[SemanticConvention.GEN_AI_REQUEST_TEMPERATURE] == 0.3
    assert attrs[SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS] == 64
    assert attrs[SemanticConvention.GEN_AI_REQUEST_TOP_P] == 0.8


def test_openai_chat_event_preserves_reported_zero_seed():
    tracer, exporter = _tracer_and_exporter()
    events = MagicMock()
    wrapper = _wrapper(chat_completions, tracer, events)

    wrapper(
        _returning(_chat_completion()),
        _openai_instance(),
        [],
        {
            "model": "gpt-4o-mini",
            "messages": [{"role": "user", "content": "ping"}],
            "seed": 0,
        },
    )

    attrs = _event_attrs(events)
    assert attrs[SemanticConvention.GEN_AI_REQUEST_SEED] == 0


def test_openai_responses_event_maps_max_completion_tokens():
    tracer, exporter = _tracer_and_exporter()
    events = MagicMock()
    wrapper = _wrapper(responses, tracer, events)
    response = Response.construct(
        id="resp_1",
        model="gpt-4o-mini",
        status="completed",
        output=[],
        usage={"input_tokens": 3, "output_tokens": 1, "total_tokens": 4},
    )

    wrapper(
        _returning(response),
        _openai_instance(),
        [],
        {
            "model": "gpt-4o-mini",
            "input": "ping",
            "max_completion_tokens": 32,
        },
    )

    attrs = _event_attrs(events)
    assert attrs[SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS] == 32
