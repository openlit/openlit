"""LiteLLM against a local server, with the provider instrumentations active too."""

from importlib import import_module
from importlib.metadata import packages_distributions, version

import pytest
from opentelemetry.instrumentation.genai.anthropic import AnthropicInstrumentor
from opentelemetry.instrumentation.genai.openai import OpenAIInstrumentor
from packaging.version import Version

from openlit.instrumentation.litellm import LiteLLMInstrumentor

litellm = pytest.importorskip("litellm")
if "litellm" not in packages_distributions()["litellm"]:
    pytest.skip("this is Crawl4AI's fork of litellm", allow_module_level=True)
if Version(version("litellm")) < Version("1.110"):
    # Some agent frameworks pin one that fails some of this without OpenLIT too.
    pytest.skip("needs a newer litellm", allow_module_level=True)
litellm.telemetry = False
litellm.suppress_debug_info = True

MESSAGES = [{"role": "user", "content": "Weather in Paris?"}]
USAGE = {
    "prompt_tokens": 1000,
    "completion_tokens": 100,
    "total_tokens": 1100,
    "prompt_tokens_details": {"cached_tokens": 400},
}


def respond(model, stream):
    """Answer like OpenAI's Responses API."""
    content = {"type": "output_text", "text": "Sunny", "annotations": []}
    message = {"type": "message", "id": "o1", "role": "assistant", "content": [content]}
    response = {
        "id": "r1",
        "object": "response",
        "created_at": 1,
        "status": "completed",
        "model": model,
        "output": [{**message, "status": "completed"}],
        "parallel_tool_calls": True,
        "tool_choice": "auto",
        "tools": [],
        "usage": {
            "input_tokens": 1000,
            "input_tokens_details": {"cached_tokens": 400},
            "output_tokens": 100,
            "output_tokens_details": {"reasoning_tokens": 0},
            "total_tokens": 1100,
        },
    }
    event = {"type": "response.completed", "sequence_number": 1, "response": response}
    return [event] if stream else response


def reply(path, body):
    """Answer like OpenAI, or like Anthropic on its path."""
    model = body.get("model") if isinstance(body, dict) else None
    if path.endswith("/embeddings"):
        data = [{"object": "embedding", "index": 0, "embedding": [0.1, 0.2]}]
        usage = {"prompt_tokens": 1000, "total_tokens": 1000}
        return {"object": "list", "model": model, "data": data, "usage": usage}
    if path.endswith("/images/generations"):
        return {"created": 1, "data": [{"url": "http://image"}]}
    if path.endswith("/transcriptions"):
        return {"text": "hello", "duration": 3.0}
    if path.endswith("/messages"):
        return {
            "id": "m1",
            "type": "message",
            "role": "assistant",
            "model": model,
            "content": [{"type": "text", "text": "Sunny"}],
            "stop_reason": "end_turn",
            "usage": {
                "input_tokens": 100,
                "output_tokens": 10,
                "cache_read_input_tokens": 30,
                "cache_creation_input_tokens": 20,
            },
        }
    if path.endswith("/responses"):
        return respond(model, body.get("stream"))
    base = {"id": "r1", "created": 1, "model": model}
    if not body.get("stream"):
        message = {"role": "assistant", "content": "Sunny"}
        choice = {"index": 0, "finish_reason": "stop", "message": message}
        return {
            **base,
            "object": "chat.completion",
            "choices": [choice],
            "usage": USAGE,
        }

    def chunk(delta, finish=None, **extra):
        choice = {"index": 0, "delta": delta, "finish_reason": finish}
        kind = "chat.completion.chunk"
        return {**base, "object": kind, "choices": [choice], **extra}

    return [
        chunk({"role": "assistant", "content": "Sun"}),
        chunk({"content": "ny"}),
        chunk({}, "stop"),
        {**base, "object": "chat.completion.chunk", "choices": [], "usage": USAGE},
    ]


@pytest.fixture(name="options")
def _options(telemetry, server):
    for instrumentor in (LiteLLMInstrumentor, OpenAIInstrumentor):
        telemetry.instrument(instrumentor)
    telemetry.instrument(AnthropicInstrumentor)
    server.reply = reply
    return {"api_base": server.url, "api_key": "test", "num_retries": 0}


def check_chat(span):
    """Check what every OpenAI-shaped chat call records."""
    attributes = span.attributes
    assert span.name == "chat priced-model"
    assert span.instrumentation_scope.name == "openlit.instrumentation.litellm"
    assert attributes["gen_ai.provider.name"] == "openai"
    assert attributes["server.address"] == "127.0.0.1"
    assert attributes["gen_ai.usage.input_tokens"] == 1000
    assert attributes["gen_ai.usage.cache_read.input_tokens"] == 400
    assert attributes["gen_ai.usage.cost"] == pytest.approx(1.2)
    assert attributes["gen_ai.response.finish_reasons"] == ("stop",)
    (question,) = attributes["gen_ai.input.messages"]
    (answer,) = attributes["gen_ai.output.messages"]
    assert question["parts"][0]["content"] == "Weather in Paris?"
    assert answer["parts"][0]["content"] == "Sunny"


def test_every_target_exists(telemetry):
    """The installed LiteLLM has everything we patch."""
    instance = telemetry.instrument(LiteLLMInstrumentor)
    assert len(instance._patched) == len(list(instance.patches))


@pytest.mark.parametrize("function", ["litellm.completion", "litellm.main.completion"])
def test_chat_is_one_span(options, telemetry, function):
    """Positional arguments work, and the OpenAI client adds no second span."""
    owner = litellm.main if ".main." in function else litellm
    owner.completion("openai/priced-model", MESSAGES, temperature=0.5, **options)
    (span,) = telemetry.spans()
    check_chat(span)
    assert span.attributes["gen_ai.request.temperature"] == 0.5


@pytest.mark.parametrize("owner", [litellm, litellm.main])
async def test_async_chat_is_one_span(options, telemetry, owner):
    """``acompletion`` calls ``completion`` inside. Only the outer one counts."""
    await owner.acompletion("openai/priced-model", MESSAGES, **options)
    (span,) = telemetry.spans()
    check_chat(span)


@pytest.mark.parametrize("owner", [litellm, litellm.main])
def test_stream(options, telemetry, owner):
    """Usage is recorded without the app having asked LiteLLM for it."""
    stream = owner.completion(
        model="openai/priced-model", messages=MESSAGES, stream=True, **options
    )
    assert isinstance(stream, litellm.CustomStreamWrapper)
    said = "".join(chunk.choices[0].delta.content or "" for chunk in stream)
    assert said == "Sunny"
    (span,) = telemetry.spans()
    check_chat(span)
    assert span.attributes["gen_ai.response.time_to_first_chunk"] > 0


@pytest.mark.parametrize("owner", [litellm, litellm.main])
async def test_async_stream(options, telemetry, owner):
    """Async streams are recorded the same way."""
    stream = await owner.acompletion(
        model="openai/priced-model",
        messages=MESSAGES,
        stream=True,
        stream_options={"include_usage": True},
        **options,
    )
    assert [chunk async for chunk in stream]
    (span,) = telemetry.spans()
    check_chat(span)


def test_closing_a_stream_early_ends_its_span(options, telemetry):
    """A consumer that stops reading still leaves one finished span."""
    stream = litellm.completion(
        model="openai/m", messages=MESSAGES, stream=True, **options
    )
    next(iter(stream))
    stream.close()
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.response.finish_reasons"] == ("interrupted",)
    assert "error.type" not in span.attributes


@pytest.fixture(name="cache")
def _cache(monkeypatch):
    monkeypatch.setattr(litellm, "cache", litellm.Cache(type="local"))


def check_cached(telemetry, metric):
    """The second of two equal calls is marked, and costs and counts nothing."""
    first, second = telemetry.spans()
    assert first.attributes["gen_ai.usage.cost"] > 0
    assert "gen_ai.response.cached" not in first.attributes
    assert second.attributes["gen_ai.response.cached"] is True
    assert not [name for name in second.attributes if "gen_ai.usage" in name]
    metrics = telemetry.metrics()
    durations = metrics[metric]
    assert sorted(
        p.attributes.get("gen_ai.response.cached", False) for p in durations
    ) == [False, True]
    for name, points in metrics.items():
        if "token" in name or "usage" in name:
            assert not any("gen_ai.response.cached" in p.attributes for p in points)


@pytest.mark.parametrize("stream", [False, True])
def test_cached_answer(options, telemetry, cache, stream):  # pylint: disable=unused-argument
    """An answer from LiteLLM's cache used no tokens."""
    for _ in range(2):
        answer = litellm.completion(
            model="openai/priced-model",
            messages=MESSAGES,
            stream=stream,
            caching=True,
            **options,
        )
        if stream:
            list(answer)
    check_cached(telemetry, "gen_ai.client.inference.duration")


def test_cached_embedding(options, telemetry, cache):  # pylint: disable=unused-argument
    """The same goes for embeddings."""
    for _ in range(2):
        litellm.embedding(
            model="openai/priced-embedding", input=["x"], caching=True, **options
        )
    check_cached(telemetry, "gen_ai.client.embeddings.duration")


async def test_router(options, telemetry):
    """The router goes through ``acompletion``."""
    router = litellm.Router(
        [
            {
                "model_name": "alias",
                "litellm_params": {"model": "openai/priced-model", **options},
            }
        ]
    )
    await router.acompletion(model="alias", messages=MESSAGES)
    stream = await router.acompletion(model="alias", messages=MESSAGES, stream=True)
    assert [chunk async for chunk in stream]
    first, second = telemetry.spans()
    check_chat(first)
    check_chat(second)


async def test_text_completion(options, telemetry):
    """Text completions are chat calls underneath."""
    litellm.text_completion(model="groq/m", prompt="Hi", **options)
    await litellm.atext_completion(model="groq/m", prompt="Hi", **options)
    names = [span.name for span in telemetry.spans()]
    assert names == ["text_completion m", "text_completion m"]


def test_anthropic_usage(options, telemetry):
    """Input tokens include the cached ones, reads and writes."""
    options["api_base"] += "/v1/messages"
    litellm.completion(
        model="anthropic/claude-sonnet-4-5", messages=MESSAGES, **options
    )
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.provider.name"] == "anthropic"
    assert span.attributes["gen_ai.usage.input_tokens"] == 150
    assert span.attributes["gen_ai.usage.cache_read.input_tokens"] == 30
    assert span.attributes["gen_ai.usage.cache_write.input_tokens"] == 20


@pytest.mark.parametrize(
    ("model", "provider"),
    [
        ("azure/deployment", "azure.ai.openai"),
        ("bedrock/converse/x", "aws.bedrock"),
        ("gemini/gemini-3-pro", "gcp.gemini"),
        ("gpt-4o", "openai"),
        ("claude-sonnet-4-5", "anthropic"),
        ("openrouter/openai/gpt-4o", "openrouter"),
    ],
)
@pytest.mark.parametrize("is_old", [False, True])
def test_provider(monkeypatch, telemetry, model, provider, is_old):
    """The provider is the one LiteLLM picks, by its conventional name."""
    if is_old:
        name = "resolve_model_and_provider_for_metadata"
        module = import_module("litellm.litellm_core_utils.get_llm_provider_logic")
        monkeypatch.delattr(module, name)
    telemetry.instrument(LiteLLMInstrumentor)
    litellm.completion(model=model, messages=MESSAGES, mock_response="Hi")
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.provider.name"] == provider


async def test_embeddings(options, telemetry):
    """One span each, with positional arguments too."""
    litellm.embedding("openai/priced-embedding", ["a"], **options)
    await litellm.aembedding("openai/priced-embedding", ["a"], **options)
    await litellm.main.aembedding("openai/priced-embedding", ["a"], **options)
    spans = telemetry.spans()
    assert [span.name for span in spans] == ["embeddings priced-embedding"] * 3
    for span in spans:
        assert span.attributes["gen_ai.provider.name"] == "openai"
        assert span.attributes["gen_ai.usage.cost"] == pytest.approx(1.0)


async def test_media(options, telemetry):
    """Images, speech and transcripts are priced by size, character and second."""
    await litellm.aimage_generation(
        prompt="A cat", model="openai/priced-image", **options
    )
    await litellm.aspeech("openai/priced-audio", "x" * 1000, "alloy", **options)
    litellm.transcription("openai/priced-audio", ("a.wav", b"x"), **options)
    image, speech, transcript = telemetry.spans()
    assert image.name == "generate_content priced-image"
    assert image.attributes["gen_ai.usage.cost"] == pytest.approx(0.5)
    assert speech.attributes["gen_ai.usage.cost"] == pytest.approx(1.0)
    assert transcript.attributes["gen_ai.usage.cost"] == pytest.approx(3.0)


async def test_error(options, telemetry, server):
    """A failed call is one failed span, and still raises."""
    server.reply = lambda path, body: 500
    with pytest.raises(litellm.InternalServerError):
        litellm.completion(model="openai/m", messages=MESSAGES, **options)
    with pytest.raises(litellm.InternalServerError):
        await litellm.acompletion(model="openai/m", messages=MESSAGES, **options)
    first, second = telemetry.spans()
    for span in (first, second):
        assert not span.status.is_ok
        assert "internal_server_error" in span.attributes["error.type"]


def test_anthropic_stream_usage(options, telemetry, server):
    """Anthropic spreads usage over two events."""
    options["api_base"] += "/v1/messages"
    usage = {"input_tokens": 100, "cache_read_input_tokens": 30, "output_tokens": 1}
    server.reply = lambda path, body: [
        {
            "type": "message_start",
            "message": {
                "id": "m1",
                "type": "message",
                "role": "assistant",
                "model": "claude-sonnet-4-5",
                "content": [],
                "stop_reason": None,
                "usage": usage,
            },
        },
        {
            "type": "content_block_delta",
            "index": 0,
            "delta": {"type": "text_delta", "text": "Sunny"},
        },
        {
            "type": "message_delta",
            "delta": {"stop_reason": "end_turn"},
            "usage": {"output_tokens": 10},
        },
        {"type": "message_stop"},
    ]
    stream = litellm.completion(
        model="anthropic/claude-sonnet-4-5", messages=MESSAGES, stream=True, **options
    )
    assert list(stream)
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.usage.input_tokens"] == 130
    assert span.attributes["gen_ai.usage.output_tokens"] == 10
    assert span.attributes["gen_ai.usage.cache_read.input_tokens"] == 30


def test_missing_usage(options, telemetry, server):
    """Some OpenAI-compatible servers send no usage at all."""
    server.reply = lambda path, body: {**reply(path, body), "usage": None}
    litellm.completion(model="openai/m", messages=MESSAGES, **options)
    (span,) = telemetry.spans()
    assert span.status.is_ok
    assert span.attributes["gen_ai.output.messages"][0]["parts"][0]["content"]


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("is_async", [False, True])
async def test_responses(options, telemetry, stream, is_async):
    """The Responses API gives one span, whichever way it is called."""
    given = {"model": "openai/priced-model", "input": "Weather in Paris?", **options}
    if is_async:
        result = await litellm.aresponses(**given, stream=stream)
        if stream:
            assert [event async for event in result]
    else:
        result = litellm.responses(**given, stream=stream)
        if stream:
            assert list(result)
    (span,) = telemetry.spans()
    check_chat(span)


async def test_responses_for_a_provider_without_them(options, telemetry):
    """LiteLLM turns these into chat calls, which are not recorded again."""
    await litellm.aresponses(
        model="anthropic/claude-sonnet-4-5", input="Weather in Paris?", **options
    )
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.provider.name"] == "anthropic"
    assert span.attributes["gen_ai.usage.input_tokens"] > 0
