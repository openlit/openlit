"""A scripted OpenAI server for agent tests: one tool call, then an answer."""

import threading
import time
from collections import Counter
from contextlib import contextmanager

from opentelemetry.trace import SpanKind, StatusCode

USAGE = {
    "prompt_tokens": 1000,
    "completion_tokens": 100,
    "total_tokens": 1100,
    "prompt_tokens_details": {"cached_tokens": 400},
}


def reply(_path, body):
    """Ask for the weather tool once, then answer, streaming if asked."""
    answered = any(message["role"] == "tool" for message in body["messages"])
    if answered or not body.get("tools"):
        message, finish = {"role": "assistant", "content": "Sunny"}, "stop"
    else:
        name = body["tools"][0]["function"]["name"]
        function = {"name": name, "arguments": '{"city": "Paris"}'}
        call = {"id": "call_1", "type": "function", "function": function}
        message = {"role": "assistant", "content": None, "tool_calls": [call]}
        finish = "tool_calls"
    base = {"id": "r1", "created": 1, "model": body["model"]}
    if not body.get("stream"):
        choice = {"index": 0, "finish_reason": finish, "message": message}
        return {
            **base,
            "object": "chat.completion",
            "choices": [choice],
            "usage": USAGE,
        }
    for index, call in enumerate(message.get("tool_calls") or ()):
        call["index"] = index
    base["object"] = "chat.completion.chunk"
    return [
        {**base, "choices": [{"index": 0, "delta": message, "finish_reason": None}]},
        {**base, "choices": [{"index": 0, "delta": {}, "finish_reason": finish}]},
        {**base, "choices": [], "usage": USAGE},
    ]


def tree(spans):
    """Return the spans as "parent > child" lines, checking they share a trace."""
    assert len({span.context.trace_id for span in spans}) == 1
    names = {span.context.span_id: span.name for span in spans}
    return Counter(
        f"{names.get(span.parent.span_id)} > {span.name}" if span.parent else span.name
        for span in spans
    )


def by_operation(spans, operation):
    """Return the spans of one GenAI operation."""
    return [s for s in spans if s.attributes.get("gen_ai.operation.name") == operation]


def weather(city: str) -> str:
    """Tell the weather."""
    return f"Sunny in {city}"


@contextmanager
def mcp_over_http(server):
    """Serve MCP from another thread, where only ``_meta`` carries the trace."""
    import uvicorn  # pylint: disable=import-outside-toplevel

    app = server.streamable_http_app()
    http = uvicorn.Server(uvicorn.Config(app, port=0, log_level="error"))
    thread = threading.Thread(target=http.run, daemon=True)
    thread.start()
    while not http.started:
        time.sleep(0.01)
    port = http.servers[0].sockets[0].getsockname()[1]
    yield f"http://127.0.0.1:{port}/mcp"
    http.should_exit = True
    thread.join(5)


@contextmanager
def mcp_weather():
    """Serve the weather tool over MCP."""
    from mcp.server.mcpserver import MCPServer  # pylint: disable=C0415

    server = MCPServer("srv")
    server.tool()(weather)
    # pylint: disable-next=contextmanager-generator-missing-cleanup
    with mcp_over_http(server) as url:
        yield url


def check_mcp_execution(spans):
    """Check a framework's MCP tool call: one execution, the server's span below."""
    (tool,) = [s for s in spans if s.name.startswith("execute_tool")]
    (server,) = [s for s in spans if s.name == "tools/call weather"]
    assert server.kind is SpanKind.SERVER
    assert server.parent.span_id == tool.context.span_id
    assert tool.attributes["mcp.method.name"] == "tools/call"
    assert tool.attributes["jsonrpc.request.id"]
    assert tool.status.status_code is not StatusCode.ERROR
