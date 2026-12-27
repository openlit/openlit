"""Haystack: pipelines, agents, tools and retrievers.

Haystack reports what it does to one tracer object, meant for integrations to
replace. Ours turns the operations the GenAI conventions know into spans. Model
calls and databases are recorded by the clients Haystack calls.
"""

from collections.abc import Callable, Iterator
from contextlib import contextmanager
from typing import Any

from opentelemetry.context import (
    Context,
    attach,
    detach,
    get_current,
    get_value,
    set_value,
)
from opentelemetry.util.genai.types import Error, RetrievalDocument
from opentelemetry.util.genai.utils import object_to_any_value

from openlit._agents import answer, describe_tools
from openlit._chat import get, input_messages, text
from openlit._integration import Integration

_CURRENT = "openlit-haystack-span"


def _messages(messages: Any) -> list[Any]:
    try:
        return input_messages(
            [message.to_openai_dict_format(False) for message in messages or ()]
        )
    except ValueError:  # A message OpenAI has no format for.
        return []


def _start_pipeline(handler: Any, tags: dict[str, Any], _outer: Any, context: Context):
    name = text(get(tags.get("haystack.pipeline.metadata"), "name"))
    return handler.workflow(name, context=context, _attach_to_context=False)


def _start_agent(handler: Any, tags: dict[str, Any], outer: Any, context: Context):
    invocation = handler.invoke_local_agent(
        # Haystack agents only have a name inside a pipeline.
        agent_name=get(outer, "tags", "haystack.component.name"),
        context=context,
        _attach_to_context=False,
    )
    tools = tags.get("haystack.agent.tools")
    if isinstance(tools, list):
        invocation.tool_definitions = describe_tools(tools)
    return invocation


def _start_tool(handler: Any, tags: dict[str, Any], _outer: Any, context: Context):
    invocation = handler.tool(
        tags["haystack.tool.name"],
        tool_type="function",
        context=context,
        _attach_to_context=False,
    )
    invocation.tool_description = text(tags.get("haystack.tool.description"))
    return invocation


def _start_component(handler: Any, tags: dict[str, Any], _outer: Any, context: Context):
    if not str(tags.get("haystack.component.type")).endswith("Retriever"):
        return None
    return handler.retrieval(
        data_source_id=text(tags.get("haystack.component.name")),
        context=context,
        _attach_to_context=False,
    )


_START: dict[str, Callable[..., Any]] = {
    "haystack.pipeline.run": _start_pipeline,
    "haystack.agent.run": _start_agent,
    "haystack.agent.step.tool": _start_tool,
    "haystack.component.run": _start_component,
}


def _set_agent_input(invocation: Any, value: Any) -> None:
    invocation.input_messages = _messages(get(value, "messages"))


def _set_agent_output(invocation: Any, value: Any) -> None:
    invocation.output_messages = answer(get(value, "last_message", "text"))


def _set_tool_input(invocation: Any, value: Any) -> None:
    invocation.arguments = object_to_any_value(value)


def _set_tool_result(invocation: Any, value: Any) -> None:
    invocation.tool_result = object_to_any_value(value)


def _set_query(invocation: Any, value: Any) -> None:
    invocation.query_text = text(get(value, "query"))


def _set_documents(invocation: Any, value: Any) -> None:
    invocation.documents = [
        RetrievalDocument(id=document.id, score=document.score)
        for document in get(value, "documents") or ()
    ]


_CONTENT: dict[str, Callable[[Any, Any], None]] = {
    "haystack.agent.input": _set_agent_input,
    "haystack.agent.output": _set_agent_output,
    "haystack.agent.step.tool.input": _set_tool_input,
    "haystack.agent.step.tool.result": _set_tool_result,
}
_RETRIEVER_CONTENT: dict[str, Callable[[Any, Any], None]] = {
    "haystack.component.input": _set_query,
    "haystack.component.output": _set_documents,
}


class _Span:
    """What Haystack gets for every operation, recorded or not."""

    def __init__(self, tags: dict[str, Any], invocation: Any, users: Any, content: Any):
        self.tags = tags
        self.invocation = invocation
        self.context: Context | None = None
        self.users = users  # The span of the tracer the app had set.
        self._content = content

    def set_tag(self, key: str, value: Any) -> None:
        """Pass a tag on. The only one we need says that a tool failed."""
        self.users.set_tag(key, value)
        if key == "haystack.tool.error" and value and self.invocation:
            self.invocation.fail(Error(message="", type="_OTHER"))

    def set_tags(self, tags: dict[str, Any]) -> None:
        """Set several tags."""
        for key, value in tags.items():
            self.set_tag(key, value)

    def set_content_tag(self, key: str, value: Any) -> None:
        """Record inputs and outputs, if content is captured."""
        self.users.set_content_tag(key, value)
        if record := self._content.get(key):
            record(self.invocation, value)

    def raw_span(self) -> Any:
        """Return the span of the app's own tracer."""
        return self.users.raw_span()

    def get_correlation_data_for_logs(self) -> dict[str, Any]:
        """Return what the app's own tracer adds to logs."""
        return self.users.get_correlation_data_for_logs()


class _Tracer:
    """Haystack's tracer interface. Also feeds the tracer the app had set."""

    def __init__(self, integration: Integration, users: Any) -> None:
        self._integration = integration
        self.users = users

    def current_span(self) -> Any:
        """Return the innermost operation, for use as a parent."""
        return get_value(_CURRENT)

    @contextmanager
    def trace(
        self,
        operation_name: str,
        tags: dict[str, Any] | None = None,
        parent_span: Any = None,
    ) -> Iterator[_Span]:
        """Record one operation."""
        tags = tags or {}
        outer = self.current_span()
        context = get_current()
        # A thread without our context is told its parent instead.
        if outer is None and (parent := get(parent_span, "context")):
            outer, context = parent_span, parent
        users_parent = get(parent_span, "users")
        start = _START.get(operation_name)
        invocation = (
            start(self._integration.handler, tags, outer, context) if start else None
        )
        content: dict[str, Any] = {}
        if invocation and self._integration.capture_content:
            is_component = operation_name == "haystack.component.run"
            content = _RETRIEVER_CONTENT if is_component else _CONTENT
        with self.users.trace(operation_name, tags, users_parent) as users:
            span = _Span(tags, invocation, users, content)
            if invocation is None:
                with _attached(span, context):
                    yield span
                return
            # A failure inside `activate` also fails the invocation.
            with invocation.activate(), _attached(span, get_current()):
                yield span
            invocation.stop()


@contextmanager
def _attached(span: _Span, context: Context) -> Iterator[None]:
    """Make the context current, with the span in it for the calls inside."""
    span.context = set_value(_CURRENT, span, context)
    token = attach(span.context)
    try:
        yield
    finally:
        detach(token)


class HaystackInstrumentor(Integration):
    """Records Haystack through its tracer."""

    name = "haystack"
    requires = ("haystack-ai >= 3.6.0",)

    def _instrument(self, **kwargs: Any) -> None:
        # pylint: disable=import-outside-toplevel
        from haystack import tracing

        super()._instrument(**kwargs)
        tracing.enable_tracing(_Tracer(self, tracing.tracer.actual_tracer))

    def _uninstrument(self, **kwargs: Any) -> None:
        # pylint: disable=import-outside-toplevel
        from haystack import tracing

        super()._uninstrument(**kwargs)
        # Leave a tracer the app has set since then.
        if isinstance(ours := tracing.tracer.actual_tracer, _Tracer):
            tracing.enable_tracing(ours.users)
