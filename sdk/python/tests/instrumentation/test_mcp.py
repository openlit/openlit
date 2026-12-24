"""MCP client and server, connected in memory and over HTTP."""

import pytest
from opentelemetry.trace import SpanKind
from opentelemetry.util.genai.handler import TelemetryHandler
from opentelemetry.util.genai.types import ContentCapturingMode
from weather_agent import mcp_over_http, tree

pytest.importorskip("mcp.shared._otel", reason="needs mcp 2")
# pylint: disable=wrong-import-position
from mcp.client.client import Client
from mcp.server.mcpserver import MCPServer
from mcp.shared.exceptions import MCPError

from openlit.instrumentation.mcp import MCPInstrumentor


def make_server():
    """Serve a tool, a failing tool, a prompt and a resource."""
    server = MCPServer("weather")

    @server.tool()
    def weather(city: str) -> str:
        """Tell the weather."""
        return f"Sunny in {city}"

    @server.tool()
    def broken() -> str:
        """Always fail."""
        raise RuntimeError("no")

    @server.prompt()
    def greet(name: str) -> str:
        """Greet someone."""
        return f"Say hi to {name}"

    @server.resource("data://cities")
    def cities() -> str:
        """List cities."""
        return "Paris"

    return server


def requests(telemetry, method):
    """Return the client and server spans of one method."""
    spans = [
        s for s in telemetry.spans() if s.attributes.get("mcp.method.name") == method
    ]
    return sorted(spans, key=lambda span: span.kind is SpanKind.SERVER)


def test_every_patch_applies(telemetry):
    """The library still has every method we patch."""
    instance = telemetry.instrument(MCPInstrumentor)
    patched = [p for p in instance._patched if not p[0].startswith("fastmcp")]
    assert len(patched) == len(list(instance.patches))


@pytest.fixture(name="url")
def _url():
    # pylint: disable-next=contextmanager-generator-missing-cleanup
    with mcp_over_http(make_server()) as address:
        yield address


async def test_tool_call(telemetry, url):
    """The server's span joins the client's trace, and both are measured."""
    telemetry.instrument(MCPInstrumentor)
    async with Client(url) as client:
        await client.call_tool("weather", {"city": "Paris"})
    client_span, server_span = requests(telemetry, "tools/call")
    assert client_span.name == server_span.name == "tools/call weather"
    assert (client_span.kind, server_span.kind) == (SpanKind.CLIENT, SpanKind.SERVER)
    assert server_span.parent.span_id == client_span.context.span_id
    assert server_span.context.trace_id == client_span.context.trace_id
    for span in (client_span, server_span):
        attributes = span.attributes
        assert attributes["gen_ai.operation.name"] == "execute_tool"
        assert attributes["gen_ai.tool.name"] == "weather"
        assert attributes["gen_ai.tool.call.arguments"] == {"city": "Paris"}
        assert attributes["gen_ai.tool.call.result"]["parts"] == (
            {"type": "text", "content": "Sunny in Paris"},
        )
        assert attributes["jsonrpc.request.id"]
        assert attributes["mcp.protocol.version"]
    for side in ("client", "server"):
        points = telemetry.metrics()[f"mcp.{side}.operation.duration"]
        (point,) = [
            p for p in points if p.attributes["mcp.method.name"] == "tools/call"
        ]
        assert point.attributes["gen_ai.tool.name"] == "weather"
        assert "gen_ai.tool.call.arguments" not in point.attributes


async def test_prompts_and_resources(telemetry):
    """Other requests carry their own target."""
    telemetry.instrument(MCPInstrumentor)
    async with Client(make_server()) as client:
        await client.get_prompt("greet", {"name": "Ada"})
        await client.read_resource("data://cities")
        await client.list_tools()
    prompt, _ = requests(telemetry, "prompts/get")
    assert prompt.name == "prompts/get greet"
    assert prompt.attributes["gen_ai.prompt.name"] == "greet"
    assert "gen_ai.operation.name" not in prompt.attributes
    resource, _ = requests(telemetry, "resources/read")
    assert resource.name == "resources/read"
    assert resource.attributes["mcp.resource.uri"] == "data://cities"
    assert len(requests(telemetry, "tools/list")) == 2


async def test_errors(telemetry):
    """Tool errors and protocol errors are told apart."""
    telemetry.instrument(MCPInstrumentor)
    async with Client(make_server()) as client:
        await client.call_tool("broken", {})
        with pytest.raises(MCPError):
            await client.get_prompt("missing")
    for span in requests(telemetry, "tools/call"):
        assert span.attributes["error.type"] == "_OTHER"
        assert not span.status.is_ok
    client_span, _ = requests(telemetry, "prompts/get")
    code = client_span.attributes["rpc.status_code"]
    assert client_span.attributes["error.type"] == code
    assert int(code) < 0
    for span in telemetry.spans():
        assert "rpc.response.status_code" not in span.attributes


@pytest.mark.parametrize(("code", "is_failure"), [(-32602, False), (-32000, True)])
async def test_whose_mistake_it_was(telemetry, code, is_failure):
    """What the client did wrong is no error of the server."""
    telemetry.instrument(MCPInstrumentor)
    server = MCPServer("strict")

    @server.prompt()
    def prompt() -> str:
        """Fail with a code."""
        raise MCPError(code, "no")

    async with Client(server) as client:
        with pytest.raises(MCPError):
            await client.get_prompt("prompt")
    client_span, server_span = requests(telemetry, "prompts/get")
    assert client_span.attributes["rpc.status_code"] == str(code)
    assert client_span.attributes["error.type"] == str(code)
    assert server_span.attributes["rpc.status_code"] == str(code)
    assert ("error.type" in server_span.attributes) is is_failure
    assert server_span.status.is_unset is not is_failure


async def test_content_off(telemetry):
    """Arguments and results stay out when content is not captured."""
    telemetry.instrument(
        MCPInstrumentor, content_capturing_mode=ContentCapturingMode.NO_CONTENT
    )
    async with Client(make_server()) as client:
        await client.call_tool("weather", {"city": "Paris"})
    assert telemetry.spans()
    assert not any("Paris" in span.to_json() for span in telemetry.spans())


async def test_framework_tool_call_is_one_execution(telemetry):
    """Inside a framework's tool span the client opens no second one."""
    telemetry.instrument(MCPInstrumentor)
    handler = TelemetryHandler(tracer_provider=telemetry.tracer_provider)
    async with Client(make_server()) as client:
        with handler.tool("srv_weather"):
            await client.call_tool("weather", {"city": "Paris"})
    server_span, tool_span = [
        s for s in telemetry.spans() if "gen_ai.tool.name" in s.attributes
    ]
    assert tree([server_span, tool_span]) == {
        "execute_tool srv_weather": 1,
        "execute_tool srv_weather > tools/call weather": 1,
    }
    assert tool_span.attributes["mcp.method.name"] == "tools/call"
    assert tool_span.attributes["gen_ai.tool.name"] == "srv_weather"
    assert server_span.kind is SpanKind.SERVER


async def test_uninstrument_gives_the_sdk_its_tracer_back(telemetry):
    """Nothing is recorded after uninstrumenting."""
    instance = telemetry.instrument(MCPInstrumentor)
    instance.uninstrument()
    async with Client(make_server()) as client:
        await client.call_tool("weather", {"city": "Paris"})
    assert not telemetry.spans()
