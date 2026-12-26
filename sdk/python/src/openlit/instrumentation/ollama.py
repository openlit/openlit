"""Ollama's ``generate`` and older ``embeddings``, which the upstream instrumentation leaves out."""

from typing import Any

from opentelemetry.semconv._incubating.attributes.gen_ai_attributes import (
    GenAiOperationNameValues,
)
from opentelemetry.util.genai.types import (
    InputMessage,
    OutputMessage,
    ReasoningPart,
    TextPart,
)

from openlit._chat import get, number, server, start_embeddings, text
from openlit._integration import Call, Integration, Patch


def _server(client: Any) -> dict[str, Any]:
    return server(get(client, "_client", "base_url"))


def _start(call: Call) -> Any:
    params = call.params
    invocation = call.handler.inference(
        "ollama",
        request_model=text(params.get("model")),
        operation_name=GenAiOperationNameValues.TEXT_COMPLETION.value,
        _attach_to_context=False,
        **_server(call.instance),
    )
    options = params.get("options")
    invocation.temperature = number(get(options, "temperature"))
    invocation.top_p = number(get(options, "top_p"))
    invocation.top_k = number(get(options, "top_k"))
    invocation.seed = number(get(options, "seed"))
    # A negative num_predict means no limit.
    if (limit := number(get(options, "num_predict"))) and limit > 0:
        invocation.max_tokens = limit
    if call.capture_content:
        if prompt := params.get("prompt"):
            invocation.input_messages = [InputMessage("user", [TextPart(prompt)])]
        if system := params.get("system"):
            invocation.system_instruction = [TextPart(system)]
    return invocation


class _Reader:
    has_output = False

    def __init__(self, call: Call) -> None:
        self._capture = call.capture_content
        self._text: list[str] = []
        self._thinking: list[str] = []
        self._last: Any = None

    def add(self, chunk: Any) -> None:
        """Read one chunk. A complete response is a stream of one."""
        self._last = chunk
        self.has_output = bool(get(chunk, "response") or get(chunk, "thinking"))
        if self._capture:
            self._text.append(get(chunk, "response") or "")
            self._thinking.append(get(chunk, "thinking") or "")

    def finish(self, invocation: Any) -> None:
        """Record the response. The last chunk carries the totals."""
        last = self._last
        reason = text(get(last, "done_reason"))
        invocation.response_model_name = text(get(last, "model"))
        invocation.input_tokens = number(get(last, "prompt_eval_count"))
        invocation.output_tokens = number(get(last, "eval_count"))
        invocation.cache_read_input_tokens = number(
            get(last, "prompt_eval_cached_count")
        )
        invocation.finish_reasons = [reason] if reason else None
        if self._capture:
            parts: list[Any] = []
            if thinking := "".join(self._thinking):
                parts.append(ReasoningPart(thinking))
            parts.append(TextPart("".join(self._text)))
            invocation.output_messages = [OutputMessage("assistant", parts, reason)]


def _finish(invocation: Any, response: Any, call: Call) -> None:
    reader = _Reader(call)
    reader.add(response)
    reader.finish(invocation)


class OllamaExtrasInstrumentor(Integration):
    """Records ``generate`` and ``embeddings`` on both clients and at module level."""

    name = "ollama"
    requires = ("ollama >= 0.4.0",)
    patches = [
        Patch("ollama", f"{owner}{method}", *hooks)
        for owner in ("Client.", "AsyncClient.", "")
        for method, hooks in (
            ("generate", (_start, _finish, _Reader)),
            ("embeddings", (start_embeddings("ollama", _server),)),
        )
    ]
