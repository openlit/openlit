"""browser-use, with a stand-in for the browser and a local model server."""

import json
import os
from collections import Counter

import pytest

# Keep browser-use from sending its own telemetry.
os.environ["ANONYMIZED_TELEMETRY"] = "false"

browser_use = pytest.importorskip("browser_use", minversion="1.0")
genai_openai = pytest.importorskip("opentelemetry.instrumentation.genai.openai")

from browser_use.llm import ChatOpenAI

from openlit.instrumentation.browser_use import BrowserUseInstrumentor
from openlit.instrumentation.pydantic_ai import PydanticAIInstrumentor

USAGE = {"prompt_tokens": 1000, "completion_tokens": 100, "total_tokens": 1100}
RUN = "invoke_workflow browser_use"
AGENT = "invoke_agent browser_use"


def model(_path, body):
    """Call the ``weather`` tool once, then answer."""
    message = {"role": "assistant", "content": "It is sunny"}
    names = [tool["function"]["name"] for tool in body.get("tools", ())]
    asked = any(item["role"] == "tool" for item in body["messages"])
    if "weather" in names and not asked:
        function = {"name": "weather", "arguments": json.dumps({"city": "Paris"})}
        call = {"id": "call_1", "type": "function", "function": function}
        message = {"role": "assistant", "content": None, "tool_calls": [call]}
    reason = "tool_calls" if message.get("tool_calls") else "stop"
    choice = {"index": 0, "finish_reason": reason, "message": message}
    return {
        "id": "r1",
        "created": 1,
        "model": body["model"],
        "object": "chat.completion",
        "choices": [choice],
        "usage": USAGE,
    }


class NoBrowser(browser_use.Browser):
    """Starts nothing."""

    async def start(self):
        """Return no settings for the browser's process."""
        return {}

    async def stop(self, *_args, **_kwargs):
        """Nothing to stop."""


@pytest.fixture(name="agent")
def _agent(telemetry, server, tmp_path):
    server.reply = model
    telemetry.instrument(genai_openai.OpenAIInstrumentor)
    telemetry.instrument(PydanticAIInstrumentor)
    telemetry.instrument(BrowserUseInstrumentor)
    tools = browser_use.Tools()

    @tools.action("Look up the weather")
    def weather(city: str) -> str:
        return f"Sunny in {city}"

    return browser_use.Agent(
        "Weather in Paris?",
        llm=ChatOpenAI("priced-model", api_key="test", base_url=server.url),
        browser=NoBrowser("chromium"),
        tools=tools,
        judge=False,
        workspace=tmp_path,
    )


def tree(spans):
    """Count pairs of a span's name and its parent's."""
    by_id = {span.context.span_id: span.name for span in spans}
    return Counter(
        (span.name, by_id.get(span.parent.span_id) if span.parent else None)
        for span in spans
    )


def test_every_target_exists(telemetry):
    """This version has the method we patch, plus the one wrapped by hand."""
    instrumentor = telemetry.instrument(BrowserUseInstrumentor)
    assert len(instrumentor._patched) == len(instrumentor.patches) + 1


ONE_RUN = {
    (RUN, None): 1,
    (AGENT, RUN): 1,
    ("chat priced-model", AGENT): 2,
    ("execute_tool weather", AGENT): 1,
    # Pydantic AI counts the function that takes the final answer as a tool.
    ("execute_tool on_text", AGENT): 1,
}


def check(telemetry):
    """Check the trace of one run, and return its workflow."""
    spans = telemetry.spans()
    assert tree(spans) == ONE_RUN
    assert len({span.context.trace_id for span in spans}) == 1
    costs = [span.attributes.get("gen_ai.usage.cost") for span in spans]
    assert sum(filter(None, costs)) == pytest.approx(2.4)
    return next(span for span in spans if span.name == RUN)


async def test_run(agent, telemetry):
    """The workflow, the agent, its tool and each model call are recorded once."""
    result = await agent.run()
    assert result.text == "It is sunny"
    attributes = check(telemetry).attributes
    asked = attributes["gen_ai.input.messages"][0]["parts"][0]["content"]
    assert asked == "Weather in Paris?"
    answered = attributes["gen_ai.output.messages"][0]["parts"][0]["content"]
    assert answered == "It is sunny"
    assert "error.type" not in attributes


def test_run_sync(agent, telemetry):
    """``run_sync`` gives the same trace."""
    agent.run_sync()
    check(telemetry)


async def test_error(agent, server, telemetry):
    """A failed run returns normally, so its status is read."""
    server.reply = lambda _path, _body: 400
    result = await agent.run()
    assert result.status == "error"
    (run,) = (span for span in telemetry.spans() if span.name == RUN)
    assert run.attributes["error.type"] == "error"
