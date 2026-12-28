"""Replicate: models of every kind, run by name."""

from typing import Any

from opentelemetry.semconv._incubating.attributes.gen_ai_attributes import (
    GenAiOperationNameValues,
)
from opentelemetry.util.genai.types import TextPart

from openlit._chat import get, read_request, server, text
from openlit._integration import Call, Integration, Patch, outermost
from openlit._media import set_text_output


def _start(call: Call) -> Any:
    given = call.params.get("input") or {}
    base = get(call.instance, "_base_url") or "https://api.replicate.com"
    invocation = call.handler.inference(
        "replicate",
        request_model=str(call.params.get("ref")),
        operation_name=GenAiOperationNameValues.GENERATE_CONTENT.value,
        _attach_to_context=False,
        **server(base),
    )
    call.params = {
        **given,
        "max_tokens": given.get("max_tokens") or given.get("max_new_tokens"),
    }
    read_request(invocation, call)
    if call.capture_content and (system := text(given.get("system_prompt"))):
        invocation.system_instruction = [TextPart(system)]
    return invocation


def _finish(invocation: Any, output: Any, call: Call) -> None:
    """Record text. Language models give it in pieces, other models give files."""
    pieces = output if isinstance(output, list) else [output]
    if all(isinstance(piece, str) for piece in pieces):
        set_text_output(invocation, "".join(pieces), call)


class _Reader:
    has_output = False

    def __init__(self, call: Call) -> None:
        self._call = call
        self._pieces: list[Any] = []

    def add(self, chunk: Any) -> None:
        """Read text, or an event that carries some."""
        event = text(get(chunk, "event"))
        if event in (None, "output"):
            piece = get(chunk, "data") if event else chunk
            self.has_output = bool(piece)
            self._pieces.append(piece)

    def finish(self, invocation: Any) -> None:
        """Record the whole output."""
        _finish(invocation, self._pieces, self._call)


_METHODS = ("run", "async_run", "stream", "async_stream")


class ReplicateInstrumentor(Integration):
    """Records Replicate models."""

    name = "replicate"
    requires = ("replicate >= 1.0.0",)
    patches = [
        Patch(module, f"{owner}{method}", outermost(_start), _finish, _Reader)
        # The functions of the package are methods of a client, taken on import.
        for module, owner in (("replicate.client", "Client."), ("replicate", ""))
        for method in _METHODS
    ]
