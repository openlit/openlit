# pylint: disable=missing-function-docstring
"""Tests for OpenAI span attributes on provider call failures."""

from types import SimpleNamespace

import pytest
from openai import APITimeoutError, DefaultHttpxClient
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from openlit.instrumentation.openai.async_openai import async_chat_completions
from openlit.instrumentation.openai.openai import chat_completions, responses
from openlit._config import OpenlitConfig
from openlit.semcov import SemanticConvention


class _Recorder:
    def __init__(self):
        self.points = []

    def record(self, value, attributes=None):
        self.points.append((value, attributes))

    def add(self, value, attributes=None):
        self.points.append((value, attributes))


class _Metrics(dict):
    def __init__(self):
        super().__init__(genai_client_operation_duration=_Recorder())

    def __missing__(self, key):
        self[key] = _Recorder()
        return self[key]


def _assert_failed_duration_point(metrics):
    points = metrics["genai_client_operation_duration"].points
    assert len(points) == 1
    assert points[0][1][SemanticConvention.ERROR_TYPE] == "APITimeoutError"


def _tracer_and_exporter():
    OpenlitConfig.reset_to_defaults()
    exporter = InMemorySpanExporter()
    tracer_provider = TracerProvider()
    tracer_provider.add_span_processor(SimpleSpanProcessor(exporter))
    return tracer_provider.get_tracer("test-openai-errors"), exporter


def _openai_instance(base_url="http://localhost:11434/v1"):
    return SimpleNamespace(_client=SimpleNamespace(base_url=base_url))


def _chat_kwargs(stream=False):
    return {
        "model": "ministral-3:3b",
        "messages": [{"role": "user", "content": "ping"}],
        "stream": stream,
        "temperature": 0.3,
        "top_p": 0.8,
        "max_tokens": 64,
        "seed": 7,
        "stop": ["END"],
    }


def _openai_timeout_error():
    with DefaultHttpxClient() as client:
        request = client.build_request(
            "POST", "http://localhost:11434/v1/chat/completions"
        )
    return APITimeoutError(request=request)


def _assert_failed_chat_span(span, *, is_stream=False):
    attrs = span.attributes

    assert attrs[SemanticConvention.SERVER_ADDRESS] == "localhost"
    assert attrs[SemanticConvention.SERVER_PORT] == 11434
    assert attrs[SemanticConvention.GEN_AI_OPERATION] == (
        SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT
    )
    assert attrs[SemanticConvention.GEN_AI_PROVIDER_NAME] == (
        SemanticConvention.GEN_AI_SYSTEM_OPENAI
    )
    assert attrs[SemanticConvention.GEN_AI_REQUEST_MODEL] == "ministral-3:3b"
    assert attrs[SemanticConvention.GEN_AI_REQUEST_IS_STREAM] is is_stream
    assert attrs[SemanticConvention.ERROR_TYPE] == "APITimeoutError"

    assert attrs[SemanticConvention.GEN_AI_REQUEST_TEMPERATURE] == 0.3
    assert attrs[SemanticConvention.GEN_AI_REQUEST_TOP_P] == 0.8
    assert attrs[SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS] == 64
    assert attrs[SemanticConvention.GEN_AI_REQUEST_SEED] == 7
    assert tuple(attrs[SemanticConvention.GEN_AI_REQUEST_STOP_SEQUENCES]) == ("END",)
    assert SemanticConvention.GEN_AI_REQUEST_FREQUENCY_PENALTY not in attrs
    assert SemanticConvention.GEN_AI_REQUEST_USER not in attrs
    assert SemanticConvention.OPENAI_REQUEST_SERVICE_TIER not in attrs
    assert SemanticConvention.GEN_AI_REQUEST_CHOICE_COUNT not in attrs

    assert sum(event.name == "exception" for event in span.events) == 1


def test_sync_chat_completion_error_keeps_request_span_attributes():
    """Verify sync chat errors keep request-known OpenAI span attributes."""

    tracer, exporter = _tracer_and_exporter()
    wrapper = chat_completions(
        version="test-version",
        environment="test-env",
        application_name="test-app",
        tracer=tracer,
        pricing_info={},
        capture_message_content=False,
        metrics=None,
        disable_metrics=True,
    )

    def raise_timeout(*_args, **_kwargs):
        raise _openai_timeout_error()

    with pytest.raises(APITimeoutError):
        wrapper(raise_timeout, _openai_instance(), [], _chat_kwargs())

    spans = exporter.get_finished_spans()
    assert len(spans) == 1
    _assert_failed_chat_span(spans[0])


def test_sync_streaming_chat_completion_error_keeps_request_span_attributes():
    """Verify sync streaming setup errors keep request-known span attributes."""

    tracer, exporter = _tracer_and_exporter()
    metrics = _Metrics()
    wrapper = chat_completions(
        version="test-version",
        environment="test-env",
        application_name="test-app",
        tracer=tracer,
        pricing_info={},
        capture_message_content=False,
        metrics=metrics,
        disable_metrics=False,
    )

    def raise_timeout(*_args, **_kwargs):
        raise _openai_timeout_error()

    with pytest.raises(APITimeoutError):
        wrapper(raise_timeout, _openai_instance(), [], _chat_kwargs(stream=True))

    spans = exporter.get_finished_spans()
    assert len(spans) == 1
    _assert_failed_chat_span(spans[0], is_stream=True)
    _assert_failed_duration_point(metrics)


@pytest.mark.asyncio
async def test_async_chat_completion_error_keeps_request_span_attributes():
    """Verify async chat errors keep request-known OpenAI span attributes."""

    tracer, exporter = _tracer_and_exporter()
    wrapper = async_chat_completions(
        version="test-version",
        environment="test-env",
        application_name="test-app",
        tracer=tracer,
        pricing_info={},
        capture_message_content=False,
        metrics=None,
        disable_metrics=True,
    )

    async def raise_timeout(*_args, **_kwargs):
        raise _openai_timeout_error()

    with pytest.raises(APITimeoutError):
        await wrapper(raise_timeout, _openai_instance(), [], _chat_kwargs())

    spans = exporter.get_finished_spans()
    assert len(spans) == 1
    _assert_failed_chat_span(spans[0])


@pytest.mark.asyncio
async def test_async_streaming_chat_completion_error_keeps_request_span_attributes():
    """Verify async streaming setup errors keep request-known span attributes."""

    tracer, exporter = _tracer_and_exporter()
    metrics = _Metrics()
    wrapper = async_chat_completions(
        version="test-version",
        environment="test-env",
        application_name="test-app",
        tracer=tracer,
        pricing_info={},
        capture_message_content=False,
        metrics=metrics,
        disable_metrics=False,
    )

    async def raise_timeout(*_args, **_kwargs):
        raise _openai_timeout_error()

    with pytest.raises(APITimeoutError):
        await wrapper(raise_timeout, _openai_instance(), [], _chat_kwargs(stream=True))

    spans = exporter.get_finished_spans()
    assert len(spans) == 1
    _assert_failed_chat_span(spans[0], is_stream=True)
    _assert_failed_duration_point(metrics)


def test_sync_responses_error_keeps_request_params():
    """Verify sync Responses API errors keep the request parameters."""

    tracer, exporter = _tracer_and_exporter()
    wrapper = responses(
        version="test-version",
        environment="test-env",
        application_name="test-app",
        tracer=tracer,
        pricing_info={},
        capture_message_content=False,
        metrics=None,
        disable_metrics=True,
    )

    def raise_timeout(*_args, **_kwargs):
        raise _openai_timeout_error()

    with pytest.raises(APITimeoutError):
        wrapper(
            raise_timeout,
            _openai_instance(),
            [],
            {
                "model": "ministral-3:3b",
                "input": "ping",
                "temperature": 0.3,
                "top_p": 0.8,
                "max_output_tokens": 64,
            },
        )

    spans = exporter.get_finished_spans()
    assert len(spans) == 1
    attrs = spans[0].attributes
    assert attrs[SemanticConvention.GEN_AI_REQUEST_MODEL] == "ministral-3:3b"
    assert attrs[SemanticConvention.ERROR_TYPE] == "APITimeoutError"
    assert attrs[SemanticConvention.GEN_AI_REQUEST_TEMPERATURE] == 0.3
    assert attrs[SemanticConvention.GEN_AI_REQUEST_TOP_P] == 0.8
    assert attrs[SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS] == 64
    assert SemanticConvention.GEN_AI_REQUEST_REASONING_EFFORT not in attrs
    assert SemanticConvention.OPENAI_REQUEST_SERVICE_TIER not in attrs
    assert sum(event.name == "exception" for event in spans[0].events) == 1


def test_sync_chat_completion_error_keeps_completion_limit_and_options():
    """Verify a rejected chat call keeps completion limit, tier, and choice count."""

    tracer, exporter = _tracer_and_exporter()
    wrapper = chat_completions(
        version="test-version",
        environment="test-env",
        application_name="test-app",
        tracer=tracer,
        pricing_info={},
        capture_message_content=False,
        metrics=None,
        disable_metrics=True,
    )

    def raise_timeout(*_args, **_kwargs):
        raise _openai_timeout_error()

    kwargs = _chat_kwargs()
    kwargs.pop("max_tokens")
    kwargs["max_completion_tokens"] = 128
    kwargs["service_tier"] = "flex"
    kwargs["n"] = 3

    with pytest.raises(APITimeoutError):
        wrapper(raise_timeout, _openai_instance(), [], kwargs)

    spans = exporter.get_finished_spans()
    assert len(spans) == 1
    attrs = spans[0].attributes
    assert attrs[SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS] == 128
    assert attrs[SemanticConvention.OPENAI_REQUEST_SERVICE_TIER] == "flex"
    assert attrs[SemanticConvention.GEN_AI_REQUEST_CHOICE_COUNT] == 3


def test_sync_responses_error_keeps_reasoning_effort_and_options():
    """Verify a rejected Responses call keeps reasoning effort, tier, and choices."""

    tracer, exporter = _tracer_and_exporter()
    wrapper = responses(
        version="test-version",
        environment="test-env",
        application_name="test-app",
        tracer=tracer,
        pricing_info={},
        capture_message_content=False,
        metrics=None,
        disable_metrics=True,
    )

    def raise_timeout(*_args, **_kwargs):
        raise _openai_timeout_error()

    with pytest.raises(APITimeoutError):
        wrapper(
            raise_timeout,
            _openai_instance(),
            [],
            {
                "model": "gpt-5",
                "input": "ping",
                "reasoning": {"effort": "high"},
                "service_tier": "priority",
                "n": 2,
            },
        )

    spans = exporter.get_finished_spans()
    assert len(spans) == 1
    attrs = spans[0].attributes
    assert attrs[SemanticConvention.GEN_AI_REQUEST_REASONING_EFFORT] == "high"
    assert attrs[SemanticConvention.OPENAI_REQUEST_SERVICE_TIER] == "priority"
    assert attrs[SemanticConvention.GEN_AI_REQUEST_CHOICE_COUNT] == 2
    assert SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS not in attrs


def test_sync_streaming_responses_error_keeps_request_params_and_duration():
    """Verify a rejected streaming Responses call keeps params and records duration."""

    tracer, exporter = _tracer_and_exporter()
    metrics = _Metrics()
    wrapper = responses(
        version="test-version",
        environment="test-env",
        application_name="test-app",
        tracer=tracer,
        pricing_info={},
        capture_message_content=False,
        metrics=metrics,
        disable_metrics=False,
    )

    def raise_timeout(*_args, **_kwargs):
        raise _openai_timeout_error()

    with pytest.raises(APITimeoutError):
        wrapper(
            raise_timeout,
            _openai_instance(),
            [],
            {
                "model": "ministral-3:3b",
                "input": "ping",
                "stream": True,
                "temperature": 0.3,
                "top_p": 0.8,
                "max_output_tokens": 64,
            },
        )

    spans = exporter.get_finished_spans()
    assert len(spans) == 1
    attrs = spans[0].attributes
    assert attrs[SemanticConvention.GEN_AI_REQUEST_IS_STREAM] is True
    assert attrs[SemanticConvention.ERROR_TYPE] == "APITimeoutError"
    assert attrs[SemanticConvention.GEN_AI_REQUEST_TEMPERATURE] == 0.3
    assert attrs[SemanticConvention.GEN_AI_REQUEST_TOP_P] == 0.8
    assert attrs[SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS] == 64
    assert sum(event.name == "exception" for event in spans[0].events) == 1
    _assert_failed_duration_point(metrics)
