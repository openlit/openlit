"""Function calls in prior assistant messages remain linked to tool replies."""

import pytest
from openai.types.chat import ChatCompletionMessage

from openlit.instrumentation.openai.utils import build_input_messages


def function_call(call_id, arguments):
    """Construct one Chat Completions function call."""
    return {
        "type": "function",
        "id": call_id,
        "function": {"name": "lookup", "arguments": arguments},
    }


@pytest.mark.parametrize("content", [{}, {"content": None}, {"content": "Checking."}])
@pytest.mark.parametrize("as_sdk_message", [False, True])
def test_assistant_tool_calls_are_preserved_in_input_history(content, as_sdk_message):
    """Both wire-format messages and SDK objects preserve call IDs and arguments."""
    assistant = {
        "role": "assistant",
        **content,
        "tool_calls": [
            function_call("A", '{"key":1}'),
            function_call("B", '{"key":2}'),
        ],
    }
    messages = [
        ChatCompletionMessage(**assistant) if as_sdk_message else assistant,
        {"role": "tool", "tool_call_id": "B", "content": "second"},
        {"role": "tool", "tool_call_id": "A", "content": "first"},
    ]
    history = build_input_messages(messages)
    expected = (
        [{"type": "text", "content": "Checking."}] if content.get("content") else []
    )
    expected.extend(
        [
            {"type": "tool_call", "id": "A", "name": "lookup", "arguments": {"key": 1}},
            {"type": "tool_call", "id": "B", "name": "lookup", "arguments": {"key": 2}},
        ]
    )
    assert history[0] == {"role": "assistant", "parts": expected}
    assert [message["parts"][0]["id"] for message in history[1:]] == ["B", "A"]


def test_non_json_arguments_keep_their_original_value():
    """A provider can return function arguments that are not valid JSON."""
    message = {"role": "assistant", "tool_calls": [function_call("A", "{")]}
    part = build_input_messages([message])[0]["parts"][0]
    assert part["arguments"] == {"raw": "{"}
