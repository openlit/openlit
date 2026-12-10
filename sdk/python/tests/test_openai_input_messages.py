"""OpenAI tool replies retain their call IDs and structured content in traces."""

from openlit.instrumentation.openai.utils import build_input_messages


def test_array_tool_reply_preserves_text_parts_and_empty_strings():
    """A tool reply can contain multiple text blocks or an empty result."""
    messages = [
        {
            "role": "tool",
            "tool_call_id": "call_b",
            "content": [
                {"type": "text", "text": "second"},
                {"type": "text", "text": ""},
            ],
        },
        {"role": "tool", "tool_call_id": "call_a", "content": ""},
    ]
    assert build_input_messages(messages) == [
        {
            "role": "tool",
            "parts": [
                {
                    "type": "tool_call_response",
                    "id": "call_b",
                    "response": [
                        {"type": "text", "content": "second"},
                        {"type": "text", "content": ""},
                    ],
                }
            ],
        },
        {
            "role": "tool",
            "parts": [{"type": "tool_call_response", "id": "call_a", "response": ""}],
        },
    ]
