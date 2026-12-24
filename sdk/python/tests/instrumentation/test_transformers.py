"""The real text generation pipeline class, with its PyTorch steps replaced."""

from types import SimpleNamespace

import pytest

from openlit.instrumentation.transformers import TransformersInstrumentor

pytest.importorskip("transformers")
library = pytest.importorskip("transformers.pipelines.text_generation")
features = pytest.importorskip("transformers.pipelines.feature_extraction")

CHAT = [{"role": "user", "content": "Weather in Paris?"}]


def tensor(*shape):
    """Only the shape of a tensor matters here."""
    return SimpleNamespace(shape=shape)


@pytest.fixture(name="generate")
def fixture_generate(telemetry, monkeypatch):
    """A real pipeline whose model and tokenizer are not needed."""

    def forward(_self, inputs, **_kwargs):
        rows, answers = inputs["rows"], inputs["answers"]
        return {
            "input_ids": tensor(rows, 1000),
            "generated_sequence": tensor(rows, answers, 1100),
            "prompt_text": None,
        }

    def run(self, inputs, **kwargs):
        """Do what the base class does: one forward pass per batch."""
        if inputs == "fail":
            raise ValueError("too long")
        answers = kwargs.get("num_return_sequences", 1)
        batch = isinstance(inputs, list) and not isinstance(inputs[0], dict)
        prompts = inputs if batch else [inputs]
        rows = kwargs.get("batch_size", 1)
        for _ in range(0, len(prompts), rows):
            self._forward({"rows": rows, "answers": answers})
        records = [
            [{"generated_text": answer(prompt)} for _ in range(answers)]
            for prompt in prompts
        ]
        return records if batch else records[0]

    def answer(prompt):
        if isinstance(prompt, str):
            return f"{prompt} Sunny"
        return [*prompt, {"role": "assistant", "content": "Sunny"}]

    monkeypatch.setattr(library.TextGenerationPipeline, "_forward", forward)
    monkeypatch.setattr(library.Pipeline, "__call__", run)
    monkeypatch.setattr(TransformersInstrumentor, "requires", ())
    instance = telemetry.instrument(TransformersInstrumentor)
    assert len(instance._patched) == len(list(instance.patches))
    pipeline = object.__new__(library.TextGenerationPipeline)
    pipeline.model = SimpleNamespace(
        config=SimpleNamespace(name_or_path="priced-model")
    )
    return pipeline


def test_text(generate, telemetry):
    """The prompt is not repeated in the output, and tokens are the real ones."""
    generate("Weather in Paris?", max_new_tokens=200, temperature=0.5)
    (span,) = telemetry.spans()
    attributes = span.attributes
    assert span.name == "text_completion priced-model"
    assert attributes["gen_ai.provider.name"] == "huggingface"
    assert attributes["gen_ai.request.max_tokens"] == 200
    assert attributes["gen_ai.request.temperature"] == 0.5
    assert attributes["gen_ai.usage.input_tokens"] == 1000
    assert attributes["gen_ai.usage.output_tokens"] == 100
    assert attributes["gen_ai.usage.cost"] == pytest.approx(1.2)
    (said,) = attributes["gen_ai.output.messages"]
    assert said["parts"][0]["content"].strip() == "Sunny"


def test_chat(generate, telemetry):
    """Only the new message of a conversation is output."""
    generate(CHAT)
    (span,) = telemetry.spans()
    assert span.name == "chat priced-model"
    assert "Paris" in str(span.attributes["gen_ai.input.messages"])
    (said,) = span.attributes["gen_ai.output.messages"]
    assert [part["content"] for part in said["parts"]] == ["Sunny"]


def test_many_prompts(generate, telemetry):
    """Several prompts are one call. Tokens of its passes add up."""
    generate(["a", "b"])
    (span,) = telemetry.spans()
    assert len(span.attributes["gen_ai.output.messages"]) == 2
    assert span.attributes["gen_ai.usage.input_tokens"] == 2000
    assert span.attributes["gen_ai.usage.output_tokens"] == 200


def test_padded_batch(generate, telemetry):
    """Padding hides the real counts, so none are recorded."""
    generate(["a", "b"], batch_size=2)
    (span,) = telemetry.spans()
    assert "gen_ai.usage.input_tokens" not in span.attributes
    assert "gen_ai.usage.output_tokens" not in span.attributes


def test_dataset_untouched(generate, telemetry, monkeypatch):
    """A generator reaches the pipeline unread."""
    seen = []
    monkeypatch.setattr(
        library.Pipeline, "__call__", lambda _self, inputs, **_kwargs: iter(inputs)
    )
    prompts = (seen.append(text) or [{"generated_text": text}] for text in "ab")
    results = generate(prompts)
    assert not seen
    assert len(list(results)) == 2
    assert len(telemetry.spans()) == 1


def test_error(generate, telemetry):
    """A failed call is marked as an error and still raises."""
    with pytest.raises(ValueError):
        generate("fail")
    (span,) = telemetry.spans()
    assert span.attributes["error.type"] == "ValueError"


def test_embeddings(telemetry, monkeypatch):
    """Embeddings record the model and how long a vector is."""
    monkeypatch.setattr(library.Pipeline, "__call__", lambda *_args, **_kwargs: [[0.1]])
    monkeypatch.setattr(TransformersInstrumentor, "requires", ())
    telemetry.instrument(TransformersInstrumentor)
    pipeline = object.__new__(features.FeatureExtractionPipeline)
    config = SimpleNamespace(name_or_path="m", hidden_size=384)
    pipeline.model = SimpleNamespace(config=config)
    assert pipeline("x") == [[0.1]]
    (span,) = telemetry.spans()
    assert span.name == "embeddings m"
    assert span.attributes["gen_ai.embeddings.dimension.count"] == 384
