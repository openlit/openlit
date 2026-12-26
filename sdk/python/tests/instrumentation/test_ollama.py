"""Ollama's generate, added to the upstream instrumentation."""

import json

import pytest
from opentelemetry.instrumentation.genai.ollama import OllamaInstrumentor

from openlit.instrumentation.ollama import OllamaExtrasInstrumentor

ollama = pytest.importorskip("ollama")
httpx = pytest.importorskip("httpx")

CHUNKS = [
    {"model": "llama", "response": "Hel", "done": False},
    {
        "model": "llama",
        "response": "lo",
        "done": True,
        "done_reason": "stop",
        "prompt_eval_count": 7,
        "eval_count": 2,
    },
]


@pytest.mark.parametrize("stream", [False, True])
def test_generate(telemetry, server, stream):
    """Complete and streamed responses record the same thing."""
    telemetry.instrument(OllamaExtrasInstrumentor)
    client = ollama.Client(host=server.url)

    def handle(request):
        chunks = CHUNKS if json.loads(request.content)["stream"] else CHUNKS[1:]
        return httpx.Response(200, text="\n".join(map(json.dumps, chunks)))

    client._client = httpx.Client(
        transport=httpx.MockTransport(handle), base_url=server.url
    )
    options = {"temperature": 0.1, "num_predict": -1}
    result = client.generate("llama", "Say hello", stream=stream, options=options)
    if stream:
        assert len(list(result)) == 2
    (span,) = telemetry.spans()
    assert span.name == "text_completion llama"
    assert span.attributes["gen_ai.usage.input_tokens"] == 7
    assert span.attributes["gen_ai.request.temperature"] == 0.1
    assert "gen_ai.request.max_tokens" not in span.attributes
    assert span.attributes["server.address"] == "127.0.0.1"
    (message,) = span.attributes["gen_ai.output.messages"]
    assert message["parts"][0]["content"] == ("Hello" if stream else "lo")


@pytest.mark.parametrize("cached", [None, 5])
@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("method", ["chat", "generate"])
def test_cached_tokens(monkeypatch, telemetry, method, stream, cached):
    """Servers from 0.33.3 on say how much of the prompt was cached."""
    telemetry.instrument(OllamaInstrumentor)
    telemetry.instrument(OllamaExtrasInstrumentor)

    class Answer(ollama.ChatResponse if method == "chat" else ollama.GenerateResponse):
        """The client's next release has the field."""

        prompt_eval_cached_count: int | None = None

    fields = {"done": True, "done_reason": "stop", "model": "llama"}
    fields |= {"prompt_eval_count": 7, "eval_count": 2, "response": "Hi"}
    if method == "chat":
        fields["message"] = {"role": "assistant", "content": "Hi"}
    if cached is not None:
        fields["prompt_eval_cached_count"] = cached
    answer = Answer(**fields)
    monkeypatch.setattr(
        ollama.Client,
        "_request",
        lambda *_a, **_k: iter([answer]) if stream else answer,
    )
    client = ollama.Client()
    if method == "chat":
        messages = [{"role": "user", "content": "Hi"}]
        result = client.chat("llama", messages, stream=stream)
    else:
        result = client.generate("llama", "Hi", stream=stream)
    if stream:
        list(result)
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.usage.input_tokens"] == 7
    assert span.attributes.get("gen_ai.usage.cache_read.input_tokens") == cached
