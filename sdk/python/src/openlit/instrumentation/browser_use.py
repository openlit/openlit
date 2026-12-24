"""browser-use: one workflow for each run.

browser-use is built on Pydantic AI, whose own instrumentation records the
agent, its model calls and its tools inside the workflow. The workflow adds the
task, how the run ended, and the time spent on the browser.
"""

from typing import Any

from opentelemetry.util.genai.invocation import WorkflowInvocation
from opentelemetry.util.genai.types import Error

from openlit._agents import answer, request
from openlit._chat import get, text
from openlit._integration import Call, Integration, Patch


def _start_run(call: Call) -> WorkflowInvocation:
    invocation = call.handler.workflow("browser_use", _attach_to_context=False)
    if call.capture_content:
        invocation.input_messages = request(get(call.instance, "task"))
    return invocation


def _finish_run(invocation: WorkflowInvocation, result: Any, call: Call) -> None:
    if call.capture_content:
        invocation.output_messages = answer(text(get(result, "text")))
    # A run that fails, times out or uses up its steps returns, and says so.
    status = text(get(result, "status"))
    if status and status != "completed":
        message = text(get(result, "error")) or status
        invocation.fail(Error(message=message, type=status))


def _name_agent(wrapped, _instance, args, kwargs):
    """Name the Pydantic AI agent, which would be called after a local variable."""
    agent = wrapped(*args, **kwargs)
    if agent.name is None:
        agent.name = "browser_use"
    return agent


class BrowserUseInstrumentor(Integration):
    """Instruments browser-use."""

    name = "browser_use"
    requires = ("browser-use >= 1.0",)
    patches = (
        Patch("browser_use.agent.service", "Agent.run", _start_run, _finish_run),
    )

    def _instrument(self, **kwargs: Any) -> None:
        super()._instrument(**kwargs)
        self.wrap("browser_use.agent.service", "build_agent", _name_agent)
