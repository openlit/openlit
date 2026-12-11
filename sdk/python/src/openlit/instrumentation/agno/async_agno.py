"""
Agno async wrapper — OTel GenAI semantic convention compliant.

Mirrors the sync wrapper with async/await support and checks
deduplication flags set by the sync wrapper to prevent double-spanning.
Handles streaming via async generator wrappers.
"""

from contextlib import contextmanager
import inspect
import logging
import time
from opentelemetry import context as context_api
from opentelemetry.trace import Link, set_span_in_context
from openlit.__helpers import handle_exception
from openlit.instrumentation.agno.utils import (
    process_agno_response,
    OPERATION_MAP,
    get_span_kind,
    generate_span_name,
    _agno_team_active,
    _agno_workflow_active,
    _current_agent_model_info,
    _compute_agent_model_info,
    _agno_parent_agent,
)

logger = logging.getLogger(__name__)


def async_general_wrap(
    gen_ai_endpoint,
    version,
    environment,
    application_name,
    tracer,
    pricing_info,
    capture_message_content,
    metrics,
    disable_metrics,
):
    """Create an async wrapper for an Agno operation."""

    def wrapper(wrapped, instance, args, kwargs):
        if context_api.get_value(context_api._SUPPRESS_INSTRUMENTATION_KEY):
            return wrapped(*args, **kwargs)

        # Deduplication: if the sync variant already created a span, pass through
        if gen_ai_endpoint == "team_arun" and _agno_team_active.get():
            return wrapped(*args, **kwargs)
        if gen_ai_endpoint == "workflow_arun" and _agno_workflow_active.get():
            return wrapped(*args, **kwargs)

        method_name = getattr(wrapped, "__name__", None)
        stream = kwargs.get("stream")
        if method_name == "_arun_stream":
            stream = True
        elif stream is None and method_name == "arun":
            # Preserve the chosen mode when the caller consumes the run later.
            stream = bool(getattr(instance, "stream", False))
            kwargs = {**kwargs, "stream": stream}

        # Streaming agent/team runs return an async generator.
        if stream and gen_ai_endpoint in (
            "agent_arun",
            "agent_acontinue_run",
            "team_arun",
        ):
            return _run_stream(
                wrapped,
                instance,
                args,
                kwargs,
                gen_ai_endpoint,
                tracer,
                version,
                environment,
                application_name,
                capture_message_content,
                metrics,
                disable_metrics,
            )

        # Non-streaming: return coroutine
        return _async_invoke(
            wrapped,
            instance,
            args,
            kwargs,
            gen_ai_endpoint,
            tracer,
            version,
            environment,
            application_name,
            pricing_info,
            capture_message_content,
            metrics,
            disable_metrics,
        )

    return wrapper


async def _async_invoke(
    wrapped,
    instance,
    args,
    kwargs,
    gen_ai_endpoint,
    tracer,
    version,
    environment,
    application_name,
    pricing_info,
    capture_message_content,
    metrics,
    disable_metrics,
):
    """Coroutine helper for non-streaming async operations."""
    operation_type = OPERATION_MAP.get(gen_ai_endpoint, "invoke_agent")
    span_kind = get_span_kind(operation_type)
    span_name = generate_span_name(gen_ai_endpoint, instance, args, kwargs)

    # Propagate agent model info and instance to child execute_tool spans
    model_info_token = None
    parent_agent_token = None
    if gen_ai_endpoint.startswith("agent_"):
        model_info_token = _current_agent_model_info.set(
            _compute_agent_model_info(instance)
        )
        parent_agent_token = _agno_parent_agent.set(instance)

    # Dedup tokens
    dedup_token = None
    if gen_ai_endpoint == "team_arun":
        dedup_token = _agno_team_active.set(True)
    elif gen_ai_endpoint == "workflow_arun":
        dedup_token = _agno_workflow_active.set(True)

    # Span links: connect back to create_agent spans
    links = []
    if gen_ai_endpoint == "team_arun":
        members = (
            getattr(instance, "members", None)
            or getattr(instance, "agents", None)
            or []
        )
        for member in members:
            creation_ctx = getattr(member, "_openlit_creation_context", None)
            if creation_ctx:
                links.append(Link(creation_ctx))
    elif gen_ai_endpoint.startswith("agent_"):
        creation_ctx = getattr(instance, "_openlit_creation_context", None)
        if creation_ctx:
            links.append(Link(creation_ctx))

    try:
        with tracer.start_as_current_span(
            span_name, kind=span_kind, links=links
        ) as span:
            start_time = time.time()
            try:
                response = await wrapped(*args, **kwargs)

                process_agno_response(
                    response,
                    gen_ai_endpoint,
                    span,
                    instance,
                    args,
                    kwargs,
                    start_time,
                    environment,
                    application_name,
                    metrics,
                    capture_message_content,
                    disable_metrics,
                    version,
                )

                return response

            except Exception as e:
                handle_exception(span, e)
                raise
    finally:
        if gen_ai_endpoint == "team_arun" and dedup_token is not None:
            _agno_team_active.reset(dedup_token)
        elif gen_ai_endpoint == "workflow_arun" and dedup_token is not None:
            _agno_workflow_active.reset(dedup_token)
        if model_info_token is not None:
            _current_agent_model_info.reset(model_info_token)
        if parent_agent_token is not None:
            _agno_parent_agent.reset(parent_agent_token)


def _stream_output_kwargs(wrapped, kwargs):
    if getattr(wrapped, "__name__", None) == "_arun_stream":
        if "yield_run_output" not in inspect.signature(wrapped).parameters:
            return kwargs
    return {**kwargs, "yield_run_output": True}


@contextmanager
def _stream_context(span, agent, model_info):
    # Restore the caller's context before yielding events back to it.
    span_token = context_api.attach(set_span_in_context(span))
    try:
        if agent is None:
            yield
        else:
            model_token = _current_agent_model_info.set(model_info)
            agent_token = _agno_parent_agent.set(agent)
            try:
                yield
            finally:
                _agno_parent_agent.reset(agent_token)
                _current_agent_model_info.reset(model_token)
    finally:
        context_api.detach(span_token)


async def _run_stream(
    wrapped,
    instance,
    args,
    kwargs,
    gen_ai_endpoint,
    tracer,
    version,
    environment,
    application_name,
    capture_message_content,
    metrics,
    disable_metrics,
):
    """Trace an Agent or Team stream for its lifetime."""
    agent = instance if gen_ai_endpoint.startswith("agent_") else None
    model_info = _compute_agent_model_info(agent) if agent is not None else None
    participants = (
        (instance,)
        if agent is not None
        else (getattr(instance, "members", None) or getattr(instance, "agents", None) or ())
    )
    links = [
        Link(creation_ctx)
        for participant in participants
        if (creation_ctx := getattr(participant, "_openlit_creation_context", None))
    ]
    try:
        if agent is not None:
            from agno.run.agent import RunOutput as output_type
        else:
            from agno.run.team import TeamRunOutput as output_type
    except Exception:
        output_type = None

    yield_run_output = kwargs.get("yield_run_output") or kwargs.get(
        "yield_run_response"
    )
    span = tracer.start_span(
        generate_span_name(gen_ai_endpoint, instance, args, kwargs),
        kind=get_span_kind(OPERATION_MAP[gen_ai_endpoint]),
        links=links,
    )
    start_time = time.time()
    final_response = None
    failed = False
    stream = None
    try:
        try:
            with _stream_context(span, agent, model_info):
                stream = aiter(wrapped(*args, **_stream_output_kwargs(wrapped, kwargs)))
            while True:
                try:
                    with _stream_context(span, agent, model_info):
                        response = await anext(stream)
                except StopAsyncIteration:
                    break
                if output_type is not None and isinstance(response, output_type):
                    final_response = response
                    if not yield_run_output:
                        continue
                yield response
            if output_type is None:
                final_response = getattr(instance, "run_response", None)
        finally:
            close = getattr(stream, "aclose", None)
            if close is not None:
                with _stream_context(span, agent, model_info):
                    await close()
    except Exception as exc:
        failed = True
        handle_exception(span, exc)
        logger.error("Error in Agno stream: %s", exc)
        raise
    finally:
        try:
            with _stream_context(span, agent, model_info):
                process_agno_response(
                    final_response,
                    gen_ai_endpoint,
                    span,
                    instance,
                    args,
                    kwargs,
                    start_time,
                    environment,
                    application_name,
                    metrics,
                    capture_message_content,
                    disable_metrics,
                    version,
                    set_success_status=not failed,
                )
        except Exception as exc:
            handle_exception(span, exc)
            logger.error("Error creating Agno stream trace: %s", exc)
        finally:
            span.end()


def async_workflow_wrap(
    gen_ai_endpoint,
    version,
    environment,
    application_name,
    tracer,
    pricing_info,
    capture_message_content,
    metrics,
    disable_metrics,
):
    """Wrapper for Workflow.arun.

    Workflow.arun is a plain function that returns a coroutine when
    stream=False and an async iterator when stream=True. The wrapper returns
    the same kind of object, so both ``await workflow.arun(...)`` and
    ``async for event in workflow.arun(..., stream=True)`` keep working.
    """

    def _process(response, span, instance, args, kwargs, start_time):
        process_agno_response(
            response,
            gen_ai_endpoint,
            span,
            instance,
            args,
            kwargs,
            start_time,
            environment,
            application_name,
            metrics,
            capture_message_content,
            disable_metrics,
            version,
        )

    async def _traced_stream(result, span_name, span_kind, instance, args, kwargs):
        with tracer.start_as_current_span(span_name, kind=span_kind) as span:
            start_time = time.time()
            final_response = None
            try:
                async for event in result:
                    final_response = event
                    yield event
            except Exception as e:
                handle_exception(span, e)
                raise
            finally:
                try:
                    _process(final_response, span, instance, args, kwargs, start_time)
                except Exception as e:
                    handle_exception(span, e)

    async def _traced_await(result, span_name, span_kind, instance, args, kwargs):
        with tracer.start_as_current_span(span_name, kind=span_kind) as span:
            start_time = time.time()
            try:
                response = await result
                _process(response, span, instance, args, kwargs, start_time)
                return response
            except Exception as e:
                handle_exception(span, e)
                raise

    def wrapper(wrapped, instance, args, kwargs):
        if context_api.get_value(context_api._SUPPRESS_INSTRUMENTATION_KEY):
            return wrapped(*args, **kwargs)

        if _agno_workflow_active.get():
            return wrapped(*args, **kwargs)

        operation_type = OPERATION_MAP.get(gen_ai_endpoint, "invoke_workflow")
        span_kind = get_span_kind(operation_type)
        span_name = generate_span_name(gen_ai_endpoint, instance, args, kwargs)

        result = wrapped(*args, **kwargs)
        if hasattr(result, "__aiter__"):
            return _traced_stream(result, span_name, span_kind, instance, args, kwargs)
        if inspect.isawaitable(result):
            return _traced_await(result, span_name, span_kind, instance, args, kwargs)
        return result

    return wrapper
