"""GPT4All: local generation and embeddings."""

from typing import Any

from opentelemetry.semconv._incubating.attributes.gen_ai_attributes import (
    GenAiOperationNameValues,
)

from openlit._chat import get, input_messages, number, text
from openlit._integration import Call, Integration, Patch
from openlit._media import set_text_output

_PROVIDER = "gpt4all"


def _model(gpt4all: Any) -> str | None:
    return text(get(gpt4all, "config", "filename")) or text(
        get(gpt4all, "config", "name")
    )


def _start_generate(call: Call) -> Any:
    params = call.params
    # Outside ``chat_session()`` there is no history: the prompt goes in as is.
    history = get(call.instance, "_history")
    operation = GenAiOperationNameValues
    invocation = call.handler.inference(
        _PROVIDER,
        request_model=_model(call.instance),
        operation_name=(
            operation.TEXT_COMPLETION if history is None else operation.CHAT
        ).value,
        _attach_to_context=False,
    )
    invocation.temperature = number(params.get("temp"))
    invocation.top_p = number(params.get("top_p"))
    invocation.top_k = number(params.get("top_k"))
    invocation.max_tokens = number(params.get("n_predict") or params.get("max_tokens"))
    if call.capture_content:
        invocation.input_messages = [
            message for message in input_messages(history or []) if message.parts
        ] + input_messages(params.get("prompt"))
    return invocation


class _Text:
    """Joins the pieces of text a stream yields."""

    has_output = False

    def __init__(self, call: Call) -> None:
        self._call = call
        self._pieces: list[str] = []

    def add(self, chunk: str) -> None:
        """Keep one piece."""
        self.has_output = bool(chunk)
        if self._call.capture_content:
            self._pieces.append(chunk)

    def finish(self, invocation: Any) -> None:
        """Record the whole text."""
        set_text_output(invocation, "".join(self._pieces), self._call)


def _start_embed(call: Call) -> Any:
    invocation = call.handler.embedding(
        _PROVIDER,
        request_model=_model(get(call.instance, "gpt4all")),
        _attach_to_context=False,
    )
    invocation.dimension_count = number(call.params.get("dimensionality"))
    return invocation


def _finish_embed(invocation: Any, result: Any, call: Call) -> None:
    if call.params.get("return_dict"):
        invocation.input_tokens = number(get(result, "n_prompt_tokens"))


class GPT4AllInstrumentor(Integration):
    """Records GPT4All generation and embeddings. It does not report token counts."""

    name = "gpt4all"
    requires = ("gpt4all >= 2.6.0",)
    patches = [
        Patch(
            "gpt4all.gpt4all",
            "GPT4All.generate",
            _start_generate,
            set_text_output,
            _Text,
        ),
        Patch("gpt4all.gpt4all", "Embed4All.embed", _start_embed, _finish_embed),
    ]
