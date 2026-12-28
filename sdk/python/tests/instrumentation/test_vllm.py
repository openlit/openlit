"""vLLM, with a stub in place of the package, which needs PyTorch and a GPU.

The stub copies the signatures and result fields of vLLM 0.35.0.
"""

import sys
from types import ModuleType, SimpleNamespace

import pytest

from openlit.instrumentation.vllm import VLLMInstrumentor


def result(text="Sunny", cached=400):
    """Build what vLLM returns for one prompt."""
    output = SimpleNamespace(
        index=0, text=text, token_ids=[1] * 100, finish_reason="stop"
    )
    return SimpleNamespace(
        request_id="r1",
        prompt_token_ids=[1] * 1000,
        encoder_prompt_token_ids=None,
        num_cached_tokens=cached,
        outputs=[output],
    )


class LLM:
    """Mirrors ``vllm.LLM``."""

    model_config = SimpleNamespace(model="priced-model")

    # pylint: disable=unused-argument
    def generate(self, prompts, sampling_params=None, *, use_tqdm=True):
        """Complete one prompt or many."""
        if prompts == "fail":
            raise ValueError("too long")
        return [result() for _ in (prompts if isinstance(prompts, list) else [0])]

    def chat(self, messages, sampling_params=None, use_tqdm=True, tools=None):
        """Answer one conversation or many."""
        batch = messages if isinstance(messages[0], list) else [messages]
        return [result() for _ in batch]


@pytest.fixture(name="module")
def fixture_module(monkeypatch):
    """Put the stub where vLLM would be."""
    module = ModuleType("vllm.entrypoints.llm")
    module.LLM = type("LLM", (LLM,), {**vars(LLM)})
    for name in ("vllm", "vllm.entrypoints"):
        monkeypatch.setitem(sys.modules, name, ModuleType(name))
    monkeypatch.setitem(sys.modules, "vllm.entrypoints.llm", module)
    monkeypatch.setattr(VLLMInstrumentor, "requires", ())
    return module


@pytest.fixture(name="llm")
def fixture_llm(module, telemetry):
    """Instrument the stub."""
    instance = telemetry.instrument(VLLMInstrumentor)
    assert len(instance._patched) == len(list(instance.patches))
    return module.LLM()


def test_generate(llm, telemetry):
    """One prompt, with every setting on the span."""
    sampling = SimpleNamespace(
        temperature=0.5, top_p=0.9, top_k=5, max_tokens=50, seed=7, stop=["END"], n=2
    )
    llm.generate("Weather in Paris?", sampling)
    (span,) = telemetry.spans()
    attributes = span.attributes
    assert span.name == "text_completion priced-model"
    assert attributes["gen_ai.provider.name"] == "vllm"
    assert attributes["gen_ai.request.temperature"] == 0.5
    assert attributes["gen_ai.request.max_tokens"] == 50
    assert attributes["gen_ai.request.seed"] == 7
    assert attributes["gen_ai.request.stop_sequences"] == ("END",)
    assert attributes["gen_ai.request.choice.count"] == 2
    assert attributes["gen_ai.response.id"] == "r1"
    assert attributes["gen_ai.response.finish_reasons"] == ("stop",)
    assert attributes["gen_ai.usage.input_tokens"] == 1000
    assert attributes["gen_ai.usage.output_tokens"] == 100
    assert attributes["gen_ai.usage.cache_read.input_tokens"] == 400
    assert "Paris" in str(attributes["gen_ai.input.messages"])
    assert "Sunny" in str(attributes["gen_ai.output.messages"])


def test_batch(llm, telemetry):
    """A batch is one call, so one span with the tokens added up."""
    llm.generate(["a", {"prompt": "b"}, {"prompt_token_ids": [1]}])
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.usage.input_tokens"] == 3000
    assert span.attributes["gen_ai.usage.output_tokens"] == 300
    assert len(span.attributes["gen_ai.input.messages"]) == 2


@pytest.mark.parametrize("batch", [1, 2])
def test_chat(llm, telemetry, batch):
    """One conversation or several."""
    chat = [
        {"role": "system", "content": "Be brief"},
        {"role": "user", "content": "Weather in Paris?"},
    ]
    llm.chat(chat if batch == 1 else [chat] * batch)
    (span,) = telemetry.spans()
    assert span.name == "chat priced-model"
    assert span.attributes["gen_ai.usage.input_tokens"] == 1000 * batch
    assert len(span.attributes["gen_ai.input.messages"]) == 2 * batch


def test_error(llm, telemetry):
    """A failed call is marked as an error and still raises."""
    with pytest.raises(ValueError):
        llm.generate("fail")
    (span,) = telemetry.spans()
    assert span.attributes["error.type"] == "ValueError"
