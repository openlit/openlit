"""vLLM: offline generation with ``LLM``.

Models behind ``vllm serve`` are recorded by the client that calls them.
"""

from collections.abc import Callable
from typing import Any

from opentelemetry.semconv._incubating.attributes.gen_ai_attributes import (
    GenAiOperationNameValues,
)
from opentelemetry.util.genai.types import InputMessage, OutputMessage, TextPart

from openlit._chat import (
    finish_reason,
    get,
    input_messages,
    number,
    text,
    tool_definitions,
)
from openlit._integration import Call, Integration, Patch


def _prompt_messages(prompts: Any) -> list[InputMessage]:
    """Convert prompts: text, or a mapping with the text under ``prompt``."""
    if not isinstance(prompts, (list, tuple)):
        prompts = [prompts]
    return [
        message
        for prompt in prompts
        for message in input_messages(
            prompt if isinstance(prompt, str) else get(prompt, "prompt")
        )
    ]


def _chat_messages(messages: Any) -> list[InputMessage]:
    """Convert one conversation, or a batch of them."""
    chats = messages if messages and isinstance(messages[0], list) else [messages]
    return [message for chat in chats for message in input_messages(chat)]


def _start(
    operation: GenAiOperationNameValues, source: str, convert: Callable[[Any], Any]
) -> Callable[[Call], Any]:
    def start(call: Call) -> Any:
        params = call.params
        config = get(call.instance, "model_config") or get(
            call.instance, "llm_engine", "model_config"
        )
        invocation = call.handler.inference(
            "vllm",
            request_model=text(get(config, "model")),
            operation_name=operation.value,
            _attach_to_context=False,
        )
        sampling = params.get("sampling_params")
        # A list holds one entry per prompt, which has no place on one span.
        if sampling is not None and not isinstance(sampling, (list, tuple)):
            _read_sampling(invocation, sampling)
        if call.capture_content:
            invocation.input_messages = convert(params.get(source))
            invocation.tool_definitions = tool_definitions(params.get("tools"))
        return invocation

    return start


def _read_sampling(invocation: Any, sampling: Any) -> None:
    for name in (
        "temperature",
        "top_p",
        "top_k",
        "max_tokens",
        "seed",
        "frequency_penalty",
        "presence_penalty",
    ):
        setattr(invocation, name, number(get(sampling, name)))
    stop = get(sampling, "stop")
    invocation.stop_sequences = [stop] if isinstance(stop, str) else stop or None
    if (count := number(get(sampling, "n"))) and count > 1:
        invocation.request_choice_count = count


def _finish(invocation: Any, results: Any, call: Call) -> None:
    outputs = [output for result in results for output in result.outputs]
    if len(results) == 1:
        invocation.response_id = text(results[0].request_id)
    invocation.input_tokens = sum(
        len(result.prompt_token_ids or ())
        + len(get(result, "encoder_prompt_token_ids") or ())
        for result in results
    )
    invocation.output_tokens = sum(len(output.token_ids) for output in outputs)
    invocation.cache_read_input_tokens = sum(
        get(result, "num_cached_tokens") or 0 for result in results
    )
    invocation.finish_reasons = [
        reason for output in outputs if (reason := finish_reason(output.finish_reason))
    ]
    if call.capture_content:
        invocation.output_messages = [
            OutputMessage(
                "assistant",
                [TextPart(output.text)],
                finish_reason(output.finish_reason),
            )
            for output in outputs
        ]


class VLLMInstrumentor(Integration):
    """Records vLLM generation. One batch is one span."""

    name = "vllm"
    requires = ("vllm >= 0.5.4",)
    patches = [
        Patch(
            "vllm.entrypoints.llm",
            "LLM.generate",
            _start(
                GenAiOperationNameValues.TEXT_COMPLETION, "prompts", _prompt_messages
            ),
            _finish,
        ),
        Patch(
            "vllm.entrypoints.llm",
            "LLM.chat",
            _start(GenAiOperationNameValues.CHAT, "messages", _chat_messages),
            _finish,
        ),
    ]
