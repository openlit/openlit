"""Records speech, transcription and image calls.

The GenAI conventions cover these as ``generate_content`` with an output type.
They are billed by character, second or image, so they are priced here rather
than from token counts.
"""

from collections.abc import Callable
from typing import Any

from opentelemetry.semconv._incubating.attributes.gen_ai_attributes import (
    GenAiOperationNameValues,
    GenAiOutputTypeValues,
)
from opentelemetry.util.genai.invocation import InferenceInvocation
from opentelemetry.util.genai.types import InputMessage, OutputMessage, TextPart

from openlit._chat import client_server, get, number, text
from openlit._integration import Call
from openlit._pricing import pricing
from openlit._semconv import GEN_AI_USAGE_COST

ServerFinder = Callable[[Any], dict[str, Any]]


def set_cost(invocation: Any, cost: float | None) -> None:
    """Record a cost that token counts cannot give."""
    if cost is not None:
        invocation.attributes[GEN_AI_USAGE_COST] = cost


def start_media(
    call: Call,
    provider: str,
    output_type: GenAiOutputTypeValues | str,
    *,
    model: Any = None,
    prompt: Any = None,
    find_server: ServerFinder = client_server,
) -> InferenceInvocation:
    """Start a call that produces ``output_type`` from an optional text prompt."""
    invocation = call.handler.inference(
        provider,
        request_model=text(model) or text(call.params.get("model")),
        operation_name=GenAiOperationNameValues.GENERATE_CONTENT.value,
        _attach_to_context=False,
        **find_server(call.instance),
    )
    invocation.output_type = text(output_type)
    if call.capture_content and isinstance(prompt, str):
        invocation.input_messages = [InputMessage("user", [TextPart(prompt)])]
    return invocation


def start_speech(
    provider: str,
    *,
    text_param: str = "input",
    model_param: str = "model",
    find_server: ServerFinder = client_server,
) -> Callable[[Call], InferenceInvocation]:
    """Build the ``start`` of a text-to-speech patch, priced by character."""

    def start(call: Call) -> InferenceInvocation:
        prompt = call.params.get(text_param)
        model = text(call.params.get(model_param))
        invocation = start_media(
            call,
            provider,
            GenAiOutputTypeValues.SPEECH,
            model=model,
            prompt=prompt,
            find_server=find_server,
        )
        if isinstance(prompt, str):
            set_cost(invocation, pricing.audio(model, characters=len(prompt)))
        return invocation

    return start


def start_transcription(
    provider: str, *, find_server: ServerFinder = client_server
) -> Callable[[Call], InferenceInvocation]:
    """Build the ``start`` of a speech-to-text patch."""

    def start(call: Call) -> InferenceInvocation:
        return start_media(
            call,
            provider,
            GenAiOutputTypeValues.TEXT,
            prompt=call.params.get("prompt"),
            find_server=find_server,
        )

    return start


def finish_transcription(invocation: Any, response: Any, call: Call) -> None:
    """Record a transcript, priced by the length of the audio."""
    transcript = response if isinstance(response, str) else get(response, "text")
    set_text_output(invocation, transcript, call)
    set_tokens(invocation, response)
    seconds = number(get(response, "usage", "seconds"))
    if seconds is None:
        seconds = number(get(response, "duration"))
    if seconds is not None:
        set_cost(invocation, pricing.audio(invocation.request_model, seconds=seconds))


def set_tokens(invocation: Any, response: Any) -> None:
    """Record usage given as ``input_tokens`` and ``output_tokens``."""
    invocation.input_tokens = number(get(response, "usage", "input_tokens"))
    invocation.output_tokens = number(get(response, "usage", "output_tokens"))


def set_text_output(invocation: Any, output: Any, call: Call) -> None:
    """Record plain text as the response."""
    if call.capture_content and text(output):
        invocation.output_messages = [OutputMessage("assistant", [TextPart(output)])]


def start_image(
    provider: str, *, find_server: ServerFinder = client_server
) -> Callable[[Call], InferenceInvocation]:
    """Build the ``start`` of an image patch, priced by size and quality."""

    def start(call: Call) -> InferenceInvocation:
        params = call.params
        invocation = start_media(
            call,
            provider,
            GenAiOutputTypeValues.IMAGE,
            prompt=params.get("prompt"),
            find_server=find_server,
        )
        cost = pricing.image(
            text(params.get("model")),
            text(params.get("size")) or "1024x1024",
            text(params.get("quality")) or "standard",
            number(params.get("n")) or 1,
        )
        set_cost(invocation, cost)
        return invocation

    return start
