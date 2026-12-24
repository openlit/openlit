"""Hugging Face Transformers: the text generation and embedding pipelines."""

from collections.abc import Mapping
from typing import Any

from opentelemetry.context import get_value
from opentelemetry.semconv._incubating.attributes.gen_ai_attributes import (
    GenAiOperationNameValues,
)
from opentelemetry.util.genai.invocation import CLIENT_INFERENCE_CONTEXT_KEY
from opentelemetry.util.genai.types import OutputMessage

from openlit._chat import (
    content_parts,
    get,
    input_messages,
    message_parts,
    number,
    text,
)
from openlit._integration import Call, Integration, NativeCall, Patch

_MODULE = "transformers.pipelines.text_generation"


def _is_chat(value: Any) -> bool:
    return isinstance(value, list) and bool(value) and isinstance(value[0], Mapping)


def _start(call: Call) -> Any:
    params, pipeline = call.params, call.instance
    inputs = params.get("text_inputs")
    # One prompt, or a batch of them. Anything else is a dataset to leave unread.
    batch = isinstance(inputs, list) and not _is_chat(inputs)
    prompts = inputs if batch else [inputs]
    operation = GenAiOperationNameValues
    is_chat = any(map(_is_chat, prompts))
    invocation = call.handler.inference(
        "huggingface",
        request_model=text(get(pipeline, "model", "config", "name_or_path")),
        operation_name=(operation.CHAT if is_chat else operation.TEXT_COMPLETION).value,
        _attach_to_context=False,
    )
    invocation.temperature = number(params.get("temperature"))
    invocation.top_p = number(params.get("top_p"))
    invocation.top_k = number(params.get("top_k"))
    invocation.max_tokens = number(params.get("max_new_tokens"))
    stop = params.get("stop_sequence")
    invocation.stop_sequences = [stop] if isinstance(stop, str) else stop
    if (count := number(params.get("num_return_sequences"))) and count > 1:
        invocation.request_choice_count = count
    if call.capture_content:
        invocation.input_messages = [
            message for prompt in prompts for message in input_messages(prompt)
        ]
    return invocation


def _finish(invocation: Any, results: Any, call: Call) -> None:
    if not call.capture_content:
        return
    inputs = call.params.get("text_inputs")
    # A batch gives a list of records per prompt.
    batches = results if isinstance(results[0], list) else [results]
    prompts = inputs if isinstance(results[0], list) else [inputs]
    invocation.output_messages = [
        OutputMessage("assistant", _answer(get(record, "generated_text"), prompt))
        for prompt, records in zip(prompts, batches, strict=True)
        for record in records
    ]


def _answer(generated: Any, prompt: Any) -> list[Any]:
    """Drop the prompt, which the pipeline returns along with the new text."""
    if isinstance(generated, str):
        prefix = prompt if isinstance(prompt, str) else ""
        return content_parts(generated.removeprefix(prefix))
    return message_parts(generated[-1]) if generated else []


def _count_tokens(_invocation: Any, output: Any, _call: Call) -> None:
    """Add up the tokens of the ``generate`` calls one pipeline call makes.

    Batches and multiple answers are padded to one length, which hides how many
    tokens each really has. Their output is left uncounted rather than guessed.
    """
    usage = get_value(CLIENT_INFERENCE_CONTEXT_KEY)
    if usage is None:
        return
    prompt, generated = output["input_ids"], output["generated_sequence"]
    rows, answers, total = generated.shape
    length = 0 if prompt is None else prompt.shape[-1]
    if rows > 1 or get(usage, "padded_prompts"):
        usage.padded_prompts = True
        usage.usage_input_tokens = usage.usage_output_tokens = None
        return
    usage.usage_input_tokens = (usage.usage_input_tokens or 0) + length
    if answers == 1:
        usage.usage_output_tokens = (usage.usage_output_tokens or 0) + total - length


def _start_embeddings(call: Call) -> Any:
    config = get(call.instance, "model", "config")
    invocation = call.handler.embedding(
        "huggingface",
        request_model=text(get(config, "name_or_path")),
        _attach_to_context=False,
    )
    invocation.dimension_count = number(get(config, "hidden_size"))
    return invocation


class TransformersInstrumentor(Integration):
    """Records text generation and embedding pipelines."""

    name = "transformers"
    requires = ("transformers >= 4.48.0",)
    lazy = True
    patches = [
        Patch(_MODULE, "TextGenerationPipeline.__call__", _start, _finish),
        # Part of the call above, so it gets no span of its own.
        Patch(
            _MODULE,
            "TextGenerationPipeline._forward",
            lambda _call: NativeCall(),
            _count_tokens,
        ),
        Patch(
            "transformers.pipelines.feature_extraction",
            "FeatureExtractionPipeline.__call__",
            _start_embeddings,
        ),
    ]
