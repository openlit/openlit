# pylint: disable=too-few-public-methods
"""Vertex AI telemetry must read ``generation_config`` given as an object.

``GenerativeModel.generate_content(..., generation_config=GenerationConfig(...))``
is the documented form. ``vertexai.generative_models.GenerationConfig`` is not
a dict: it has ``to_dict()`` but no ``get()``. Reading it must not raise, or
the span is marked as an error and loses its tokens and messages even though
the call succeeded.
"""

import asyncio

from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
    InMemorySpanExporter,
)
from opentelemetry.trace import StatusCode

from openlit._config import OpenlitConfig
from openlit.instrumentation.vertexai import async_vertexai as async_mod
from openlit.instrumentation.vertexai import vertexai as sync_mod
from openlit.semcov import SemanticConvention


class FakeGenerationConfig:
    """Like vertexai's GenerationConfig: ``to_dict()`` but no ``get()``."""

    def __init__(self, **config):
        self._config = config

    def to_dict(self):
        """Return the config as a dict, as the SDK does."""
        return dict(self._config)


class FakeProtoMeta(type):
    """proto-plus defines ``to_dict`` on the message metaclass."""

    def to_dict(cls, instance):
        """Return the message as a dict, as proto-plus does."""
        return dict(instance.fields)


class FakeGapicGenerationConfig(metaclass=FakeProtoMeta):
    """Like the gapic GenerationConfig: ``to_dict`` exists only on the class."""

    def __init__(self, **fields):
        self.fields = fields


class FakeUsageMetadata:
    """Shaped like GenerationResponse.usage_metadata."""

    prompt_token_count = 4
    candidates_token_count = 1
    thoughts_token_count = 0
    cached_content_token_count = 0
    cache_creation_input_tokens = 0


class FakeChunk:
    """Shaped like a Vertex streaming chunk."""

    text = "Blue"
    usage_metadata = FakeUsageMetadata()


class FakeResponse:
    """Shaped like a non-streaming GenerationResponse."""

    text = "Blue"
    usage_metadata = FakeUsageMetadata()
    candidates = []


class FakeInstance:
    """Minimal instance so extract_vertexai_details() resolves a model name."""

    _location = "us-central1"
    _model_name = (
        "projects/p/locations/us-central1/publishers/google/models/gemini-1.5-flash"
    )


def _tracer_and_exporter():
    OpenlitConfig.reset_to_defaults()
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    return provider.get_tracer(__name__), exporter


def _wrapper(factory, tracer):
    return factory(
        version="test",
        environment="test",
        application_name="test",
        tracer=tracer,
        pricing_info={},
        capture_message_content=True,
        metrics=None,
        disable_metrics=True,
    )


def _kwargs(**extra):
    return {
        "generation_config": FakeGenerationConfig(
            temperature=0.5, max_output_tokens=64
        ),
        **extra,
    }


def _assert_span_recorded(exporter):
    span = exporter.get_finished_spans()[0]
    assert span.status.status_code == StatusCode.OK
    assert span.attributes[SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS] == 4
    assert span.attributes[SemanticConvention.GEN_AI_REQUEST_TEMPERATURE] == 0.5
    assert span.attributes[SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS] == 64
    assert "Why is the sky blue?" in span.attributes[
        SemanticConvention.GEN_AI_INPUT_MESSAGES
    ]


def test_non_streaming_generation_config_object_is_recorded():
    """A GenerationConfig object keeps the span OK and its params recorded."""
    tracer, exporter = _tracer_and_exporter()
    response = _wrapper(sync_mod.send_message, tracer)(
        lambda *_args, **_kwargs: FakeResponse(),
        FakeInstance(),
        ("Why is the sky blue?",),
        _kwargs(),
    )
    assert response.text == "Blue"
    _assert_span_recorded(exporter)


def test_streaming_generation_config_object_is_recorded():
    """Streaming twin of the non-streaming GenerationConfig test."""
    tracer, exporter = _tracer_and_exporter()
    stream = _wrapper(sync_mod.send_message, tracer)(
        lambda *_args, **_kwargs: iter([FakeChunk()]),
        FakeInstance(),
        ("Why is the sky blue?",),
        _kwargs(stream=True),
    )
    assert "".join(chunk.text for chunk in stream) == "Blue"
    _assert_span_recorded(exporter)


def test_async_non_streaming_generation_config_object_is_recorded():
    """Async twin of the non-streaming GenerationConfig test."""
    tracer, exporter = _tracer_and_exporter()

    async def fake_generate(*_args, **_kwargs):
        return FakeResponse()

    response = asyncio.run(
        _wrapper(async_mod.async_send_message, tracer)(
            fake_generate,
            FakeInstance(),
            ("Why is the sky blue?",),
            _kwargs(),
        )
    )
    assert response.text == "Blue"
    _assert_span_recorded(exporter)


def test_gapic_generation_config_is_recorded():
    """A gapic GenerationConfig, whose instances have no ``to_dict``, is read."""
    config = FakeGapicGenerationConfig(temperature=0.5, max_output_tokens=64)
    assert not hasattr(config, "to_dict")
    tracer, exporter = _tracer_and_exporter()
    _wrapper(sync_mod.send_message, tracer)(
        lambda *_args, **_kwargs: FakeResponse(),
        FakeInstance(),
        ("Why is the sky blue?",),
        {"generation_config": config},
    )
    _assert_span_recorded(exporter)


def test_dict_generation_config_is_still_recorded():
    """A plain dict generation_config keeps working."""
    tracer, exporter = _tracer_and_exporter()
    _wrapper(sync_mod.send_message, tracer)(
        lambda *_args, **_kwargs: FakeResponse(),
        FakeInstance(),
        ("Why is the sky blue?",),
        {"generation_config": {"temperature": 0.5, "max_output_tokens": 64}},
    )
    _assert_span_recorded(exporter)
