"""Initializer of Auto Instrumentation of Pydantic AI Functions"""

from typing import Collection
import importlib.metadata
from opentelemetry import trace
from opentelemetry.instrumentation.instrumentor import BaseInstrumentor
from wrapt import FunctionWrapper, resolve_path

from openlit._config import OpenlitConfig
from openlit.instrumentation.pydantic_ai.pydantic_ai import (
    agent_create,
    agent_run,
    graph_execution,
    user_prompt_processing,
    model_request_processing,
    tool_calls_processing,
)
from openlit.instrumentation.pydantic_ai.async_pydantic_ai import (
    async_agent_run,
)

def _distribution_name():
    try:
        importlib.metadata.distribution("pydantic-ai-slim")
    except importlib.metadata.PackageNotFoundError:
        return "pydantic-ai"
    return "pydantic-ai-slim"


class PydanticAIInstrumentor(BaseInstrumentor):
    """
    An instrumentor for Pydantic AI's client library.
    """

    _wrapped_methods: list[tuple[type, str, FunctionWrapper, bool]]

    def instrumentation_dependencies(self) -> Collection[str]:
        return (f"{_distribution_name()} >= 0.2.17",)

    def _instrument(self, **kwargs):
        application_name = kwargs.get("application_name", "default_application")
        environment = kwargs.get("environment", "default_environment")
        tracer = trace.get_tracer(__name__)
        metrics = OpenlitConfig.metrics_dict
        pricing_info = kwargs.get("pricing_info", {})
        capture_message_content = kwargs.get("capture_message_content", False)
        disable_metrics = kwargs.get("disable_metrics")
        version = importlib.metadata.version(_distribution_name())

        installed = []
        self._wrapped_methods = installed

        def enabled():
            return bool(installed)

        def wrap(module, method, wrapper):
            owner, attribute, original = resolve_path(module, method)
            handle = FunctionWrapper(original, wrapper, enabled=enabled)
            owned_attribute = attribute in vars(owner)
            setattr(owner, attribute, handle)
            installed.append((owner, attribute, handle, owned_attribute))

        wrap_args = (
            version,
            environment,
            application_name,
            tracer,
            pricing_info,
            capture_message_content,
            metrics,
            disable_metrics,
        )

        try:
            wrap("pydantic_ai.agent", "Agent.__init__", agent_create(*wrap_args))
            wrap("pydantic_ai.agent", "Agent.run_sync", agent_run(*wrap_args))
            wrap("pydantic_ai.agent", "Agent.run", async_agent_run(*wrap_args))
        except Exception:
            self._uninstrument()
            raise

        # Enhanced instrumentation for richer span hierarchy
        # These wrap internal Pydantic AI graph execution components
        try:
            # Agent.iter() - Graph execution iterator
            wrap(
                "pydantic_ai.agent",
                "Agent.iter",
                graph_execution(
                    version,
                    environment,
                    application_name,
                    tracer,
                    pricing_info,
                    capture_message_content,
                    metrics,
                    disable_metrics,
                ),
            )
        except Exception:
            # If Agent.iter doesn't exist, skip this instrumentation
            pass

        try:
            # UserPromptNode.run() - User prompt processing
            wrap(
                "pydantic_ai._agent_graph",
                "UserPromptNode.run",
                user_prompt_processing(
                    version,
                    environment,
                    application_name,
                    tracer,
                    pricing_info,
                    capture_message_content,
                    metrics,
                    disable_metrics,
                ),
            )
        except Exception:
            # If UserPromptNode.run doesn't exist, skip this instrumentation
            pass

        try:
            # ModelRequestNode.run() - Model request processing
            wrap(
                "pydantic_ai._agent_graph",
                "ModelRequestNode.run",
                model_request_processing(
                    version,
                    environment,
                    application_name,
                    tracer,
                    pricing_info,
                    capture_message_content,
                    metrics,
                    disable_metrics,
                ),
            )
        except Exception:
            # If ModelRequestNode.run doesn't exist, skip this instrumentation
            pass

        try:
            # CallToolsNode.run() - Tool calls processing
            wrap(
                "pydantic_ai._agent_graph",
                "CallToolsNode.run",
                tool_calls_processing(
                    version,
                    environment,
                    application_name,
                    tracer,
                    pricing_info,
                    capture_message_content,
                    metrics,
                    disable_metrics,
                ),
            )
        except Exception:
            # If CallToolsNode.run doesn't exist, skip this instrumentation
            pass

    def _uninstrument(self, **kwargs):
        installed = self._wrapped_methods.copy()
        # Disable our wrappers even when the application has wrapped them.
        self._wrapped_methods.clear()
        for owner, attribute, handle, owned_attribute in reversed(installed):
            if vars(owner).get(attribute) is handle:
                if owned_attribute:
                    setattr(owner, attribute, handle.__wrapped__)
                else:
                    delattr(owner, attribute)
