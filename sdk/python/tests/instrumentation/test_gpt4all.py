"""GPT4All, with its native model library replaced by a stub."""

import pytest

from openlit.instrumentation.gpt4all import GPT4AllInstrumentor

library = pytest.importorskip("gpt4all.gpt4all")


class FakeLLModel:
    """Stands in for the native library, which needs a downloaded model."""

    error = None

    def __init__(self, *_args, **_kwargs):
        self.embedding = True

    def load_model(self):
        """Load nothing."""
        return True

    def prompt_model(self, _prompt, _template, callback, n_predict, **_kwargs):
        """Generate two tokens."""
        if self.error:
            raise self.error
        if not n_predict:
            return
        for token, piece in enumerate(("Sun", "ny")):
            if not callback(token, piece):
                break

    def prompt_model_streaming(self, prompt, template, callback, **kwargs):
        """The same, as an iterator."""
        pieces = []

        def collect(token, piece):
            pieces.append(piece)
            return callback(token, piece)

        self.prompt_model(prompt, template, collect, **kwargs)
        yield from pieces

    def generate_embeddings(self, *_args, **_kwargs):
        """Embed."""
        return {"embeddings": [0.1], "n_prompt_tokens": 1000}


@pytest.fixture(name="model")
def fixture_model(telemetry, monkeypatch):
    """A real GPT4All over the stub."""
    config = {
        "filename": "priced-model",
        "path": "/models/priced-model",
        "systemPrompt": "",
        "promptTemplate": "{0}",
    }
    monkeypatch.setattr(library, "LLModel", FakeLLModel)
    monkeypatch.setattr(
        library.GPT4All, "retrieve_model", classmethod(lambda *_a, **_k: dict(config))
    )
    instance = telemetry.instrument(GPT4AllInstrumentor)
    assert len(instance._patched) == len(list(instance.patches))
    return library.GPT4All("priced-model", allow_download=False)


@pytest.mark.parametrize("stream", [False, True])
def test_generate(model, telemetry, stream):
    """A completion, whole or streamed."""
    result = model.generate(
        "Weather in Paris?", max_tokens=50, temp=0.5, streaming=stream
    )
    assert "".join(result) == "Sunny"
    (span,) = telemetry.spans()
    attributes = span.attributes
    assert span.name == "text_completion priced-model"
    assert attributes["gen_ai.provider.name"] == "gpt4all"
    assert attributes["gen_ai.request.max_tokens"] == 50
    assert attributes["gen_ai.request.temperature"] == 0.5
    assert "Paris" in str(attributes["gen_ai.input.messages"])
    assert "Sunny" in str(attributes["gen_ai.output.messages"])
    # The library does not say how many tokens it used, so they are estimated.
    assert attributes["gen_ai.usage.input_tokens"] > 0


def test_chat_session(model, telemetry):
    """In a session, earlier messages are part of the input."""
    with model.chat_session(system_prompt="Be brief"):
        model.generate("Hello")
        model.generate("Weather in Paris?")
    first, second = telemetry.spans()
    assert first.name == "chat priced-model"
    roles = [message["role"] for message in second.attributes["gen_ai.input.messages"]]
    assert roles == ["system", "user", "assistant", "user"]


def test_embed(telemetry, model):
    """Tokens are recorded when the app asks the library for them."""
    assert model
    embedder = library.Embed4All("priced-embedding")
    embedder.embed("a")
    embedder.embed("a", return_dict=True, dimensionality=64)
    plain, counted = telemetry.spans()
    assert plain.name == "embeddings priced-model"
    assert "gen_ai.usage.input_tokens" not in plain.attributes
    assert counted.attributes["gen_ai.usage.input_tokens"] == 1000
    assert counted.attributes["gen_ai.embeddings.dimension.count"] == 64


def test_error(model, telemetry, monkeypatch):
    """A failed call is marked as an error and still raises."""
    monkeypatch.setattr(FakeLLModel, "error", RuntimeError("no memory"))
    with pytest.raises(RuntimeError):
        model.generate("Hello")
    (span,) = telemetry.spans()
    assert span.attributes["error.type"] == "RuntimeError"
