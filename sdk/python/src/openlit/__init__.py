# pylint: disable=broad-exception-caught
"""
The __init__.py module for the openLIT package.
This module sets up the openLIT configuration and instrumentation for various
large language models (LLMs).
"""

from copy import copy
from typing import Any, Dict
from asyncio import CancelledError
import logging
import os
import re
from importlib.util import find_spec
from inspect import iscoroutinefunction, unwrap
from functools import wraps
from contextlib import ContextDecorator, contextmanager
import requests

# Import internal modules for setting up tracing and fetching pricing info.
from opentelemetry import trace as t
from opentelemetry.trace import SpanKind, Status, StatusCode, Span
from opentelemetry.sdk.resources import SERVICE_NAME, DEPLOYMENT_ENVIRONMENT
from openlit.semcov import SemanticConvention
from openlit.otel.tracing import setup_tracing
from openlit.otel.metrics import setup_meter
from openlit.otel.events import setup_events
from openlit.__helpers import (
    fetch_pricing_info,
    get_env_variable,
    set_agent_name,
    reset_agent_name,
    set_agent_version,
    reset_agent_version,
    set_custom_attributes,
    reset_custom_attributes,
    record_agent_invocation,
    record_agent_tool_error,
    truncate_content,
)
from openlit._config import OpenlitConfig  # noqa: F401 — re-exported for public API
from openlit._instrumentors import (
    MODULE_NAME_MAP,
    get_all_instrumentors,
    normalize_instrumentor_names,
)

# Import GPU instrumentor separately as it doesn't follow the standard pattern
from openlit.instrumentation.gpu import GPUInstrumentor

# Import guards and evals
import openlit.guard
import openlit.evals

# Re-export guard classes at top level for clean API:
#   openlit.PII(action="redact")  instead of  openlit.guard.PII(action="redact")
from openlit.guard import (  # noqa: F401 — public re-exports
    PII,
    PromptInjection,
    SensitiveTopic,
    TopicRestriction,
    Moderation,
    Schema,
    Custom,
    Pipeline,
    Guard,
    GuardAction,
    GuardPhase,
    GuardResult,
    PipelineResult,
    GuardError,
    GuardDeniedError,
    GuardTimeoutError,
    GuardConfigError,
)

# Set up logging for error and information messages.
logger = logging.getLogger(__name__)

CONTROLLER_MANAGED_DISABLED_INSTRUMENTORS = [
    "openai",
    "anthropic",
    "cohere",
    "mistral",
    "bedrock",
    "oci",
    "vertexai",
    "groq",
    "ollama",
    "vllm",
    "google-ai-studio",
    "azure-ai-inference",
    "litellm",
    "together",
    "httpx",
    "requests",
    "urllib",
    "urllib3",
    "aiohttp-client",
]


def module_exists(module_name):
    """Check if nested modules exist, addressing the dot notation issue."""
    parts = module_name.split(".")
    for i in range(1, len(parts) + 1):
        if find_spec(".".join(parts[:i])) is None:
            return False
    return True


def is_opentelemetry_instrumentor(instrumentor_name):
    """Check if the instrumentor is an official OpenTelemetry instrumentor."""
    opentelemetry_instrumentors = {
        "asgi",
        "django",
        "fastapi",
        "flask",
        "pyramid",
        "starlette",
        "falcon",
        "tornado",
        "aiohttp-client",
        "httpx",
        "httpx2",
        "requests",
        "urllib",
        "urllib3",
    }
    return instrumentor_name in opentelemetry_instrumentors


def instrument_if_available(
    instrumentor_name, instrumentor_instance, config, disabled_instrumentors
):
    """Instruments the specified instrumentor if its library is available."""
    # Preserve the HTTPX opt-out when a provider switches to the HTTPX2 transport.
    # OpenAI and Gnani share one chat resource. Keep its hook when either is enabled.
    chat_options = {}
    if instrumentor_name == "openai":
        chat_options = {
            "gnani_enabled": "gnani" not in disabled_instrumentors,
            "gnani_only": "openai" in disabled_instrumentors,
        }
    if (
        instrumentor_name in disabled_instrumentors
        and not chat_options.get("gnani_enabled")
    ) or (instrumentor_name == "httpx2" and "httpx" in disabled_instrumentors):
        logger.info("Instrumentor %s is disabled", instrumentor_name)
        return

    module_name = MODULE_NAME_MAP.get(instrumentor_name)
    if not module_name:
        logger.error("No module mapping for %s", instrumentor_name)
        return

    try:
        if module_exists(module_name):
            if is_opentelemetry_instrumentor(instrumentor_name):
                # OpenTelemetry instrumentations use the standard instrument() method
                instrumentor_instance.instrument()
                logger.info("OpenTelemetry instrumentor %s enabled", instrumentor_name)
            else:
                # OpenLIT custom instrumentations use extended parameters
                instrumentor_instance.instrument(
                    environment=config.environment,
                    application_name=config.application_name,
                    pricing_info=config.pricing_info,
                    capture_message_content=config.capture_message_content,
                    disable_metrics=config.disable_metrics,
                    disable_events=config.disable_events,
                    capture_db_parameters=config.capture_db_parameters,
                    **chat_options,
                )
        else:
            logger.info(
                "Library for %s (%s) not found. Skipping instrumentation",
                instrumentor_name,
                module_name,
            )
    except Exception as e:
        logger.error("Failed to instrument %s: %s", instrumentor_name, e)


def apply_controller_mode_defaults(controller_mode, disabled_instrumentors):
    """Apply controller-managed defaults for OpenLIT auto-instrumentation."""
    normalized_disabled = normalize_instrumentor_names(disabled_instrumentors)
    if controller_mode != "agent_observability":
        return normalized_disabled

    merged = list(
        dict.fromkeys(
            normalized_disabled
            + normalize_instrumentor_names(CONTROLLER_MANAGED_DISABLED_INSTRUMENTORS)
        )
    )
    logger.info(
        "Controller-managed agent observability mode enabled; default duplicate-prone instrumentors will be disabled"
    )
    return merged


def init(
    environment="default",
    application_name="default",
    service_name="default",
    otlp_endpoint=None,
    otlp_headers=None,
    disable_batch=False,
    capture_message_content=True,
    disabled_instrumentors=None,
    disable_metrics=False,
    disable_events=False,
    pricing_json=None,
    controller_mode=None,
    collect_gpu_stats=False,
    collect_system_metrics=False,
    capture_db_parameters=False,
    max_content_length=None,
    custom_span_attributes=None,
    custom_metrics_attributes=None,
    openlit_api_key=None,
    openlit_url=None,
    *,
    guards=None,
    guard_fail_open=True,
):
    """
    Initializes the openLIT configuration and setups tracing.

    This function sets up the openLIT environment with provided configurations
    and initializes instrumentors for tracing. Existing OTel providers
    (TracerProvider, MeterProvider, LoggerProvider) are auto-detected and
    reused when already configured.

    Args:
        environment (str): Deployment environment.
        application_name (str): Application name.
        otlp_endpoint (str): OTLP endpoint for exporter (Optional).
        otlp_headers (Dict[str, str]): OTLP headers for exporter (Optional).
        disable_batch (bool): Flag to disable batch span processing (Optional).
        capture_message_content (bool): Flag to trace content (Optional).
        disabled_instrumentors (List[str]): Optional. List of instrumentor names to disable.
                                          Common aliases are resolved automatically (e.g. "aiohttp"
                                          maps to "aiohttp-client"). Note: "urllib3" must be disabled
                                          separately from "requests" since requests uses urllib3
                                          internally.
        disable_metrics (bool): Flag to disable metrics (Optional).
        disable_events (bool): Flag to disable OTel Logger event emission (Optional).
        pricing_json(str): File path or url to the pricing json (Optional).
        collect_gpu_stats (bool): Flag to enable or disable GPU metrics collection.
        capture_db_parameters (bool): Capture database query parameters in per-key OTel format
                                      (db.query.parameter.<key>). WARNING: may expose sensitive data.
        max_content_length (int): Maximum character length for captured content attributes (prompts,
                                 completions, tool output, etc.). None (default) means no truncation.
                                 Set to a positive integer to truncate content to that length.
        custom_span_attributes (dict): Custom key-value attributes applied to every auto-instrumented
                                       span. Values must be valid OTel attribute types (str, int,
                                       float, bool, or sequences thereof). Optional.
        custom_metrics_attributes (dict): Custom key-value attributes applied to every metric
                                          recording. Useful for grouping metrics by custom tags
                                          (e.g., client ID, team, project). Values must be valid
                                          OTel attribute types. Optional.
        openlit_api_key (str): API key for OpenLIT server (used by openlit.eval() and
                               openlit.get_prompt()). Falls back to OPENLIT_API_KEY env var.
        openlit_url (str): URL of the OpenLIT server (used by openlit.eval() and
                           openlit.get_prompt()). Falls back to OPENLIT_URL env var.
        guards (list): List of Guard instances (e.g. ``[openlit.PII(action="redact")]``)
                       that automatically run on every LLM call.  Optional.
        guard_fail_open (bool): If True (default), guard errors resolve to allow.
                                Set to False for strict environments.
    """
    disabled_instrumentors = normalize_instrumentor_names(disabled_instrumentors)
    logger.info("Starting openLIT initialization...")

    # Handle service_name/application_name migration
    # service_name takes precedence over application_name if both are provided
    if service_name != "default":
        # service_name explicitly provided, use it
        final_service_name = service_name
    elif application_name != "default":
        # Only application_name provided, use it (silent for backward compatibility)
        final_service_name = application_name
    else:
        # Both are default, will be handled by environment variables below
        final_service_name = "default"

    # Apply environment variables for parameters not explicitly provided
    # Environment variables take precedence over default values but not over explicit parameters
    try:
        from openlit.cli.config import build_config_from_environment

        env_config = build_config_from_environment()

        # Apply env vars only if function parameters are at their default values
        if environment == "default" and "environment" in env_config:
            environment = env_config["environment"]

        # Handle service name from environment (both service_name and application_name map to same env var)
        if final_service_name == "default":
            final_service_name = env_config.get(
                "service_name",
                env_config.get(
                    "application_name", "default"
                ),  # Fallback for backward compatibility
            )
        # Skip otlp_endpoint and otlp_headers - let existing code handle them
        if disable_batch is False and "disable_batch" in env_config:
            disable_batch = env_config["disable_batch"]
        if capture_message_content is True and "capture_message_content" in env_config:
            capture_message_content = env_config["capture_message_content"]
        if not disabled_instrumentors and "disabled_instrumentors" in env_config:
            disabled_instrumentors = normalize_instrumentor_names(
                env_config["disabled_instrumentors"]
            )
        if controller_mode is None and "controller_mode" in env_config:
            controller_mode = env_config["controller_mode"]
        if disable_metrics is False and "disable_metrics" in env_config:
            disable_metrics = env_config["disable_metrics"]
        if disable_events is False and "disable_events" in env_config:
            disable_events = env_config["disable_events"]
        if pricing_json is None and "pricing_json" in env_config:
            pricing_json = env_config["pricing_json"]
        if collect_gpu_stats is False and "collect_gpu_stats" in env_config:
            collect_gpu_stats = env_config["collect_gpu_stats"]
        if collect_system_metrics is False and "collect_system_metrics" in env_config:
            collect_system_metrics = env_config["collect_system_metrics"]
        if capture_db_parameters is False and "capture_db_parameters" in env_config:
            capture_db_parameters = env_config["capture_db_parameters"]
        if max_content_length is None and "max_content_length" in env_config:
            max_content_length = env_config["max_content_length"]
        if custom_span_attributes is None and "custom_span_attributes" in env_config:
            custom_span_attributes = env_config["custom_span_attributes"]
        if custom_metrics_attributes is None and "custom_metrics_attributes" in env_config:
            custom_metrics_attributes = env_config["custom_metrics_attributes"]
        if openlit_api_key is None and "openlit_api_key" in env_config:
            openlit_api_key = env_config["openlit_api_key"]
        if openlit_url is None and "openlit_url" in env_config:
            openlit_url = env_config["openlit_url"]

    except ImportError:
        # Fallback if config module is not available - continue without env var support
        pass

    if openlit_api_key is None:
        openlit_api_key = os.getenv("OPENLIT_API_KEY")
    if openlit_url is None:
        openlit_url = os.getenv("OPENLIT_URL")

    disabled_instrumentors = apply_controller_mode_defaults(
        controller_mode,
        disabled_instrumentors,
    )
    if controller_mode == "agent_observability":
        custom_span_attributes = custom_span_attributes or {}
        custom_span_attributes.setdefault(
            "openlit.controller.mode",
            "agent_observability",
        )

    # Validate disabled instrumentors
    invalid_instrumentors = [
        name for name in disabled_instrumentors if name not in MODULE_NAME_MAP
    ]
    for invalid_name in invalid_instrumentors:
        lower_name = invalid_name.lower()
        suggestions = [k for k in MODULE_NAME_MAP if lower_name in k or k in lower_name]
        if suggestions:
            logger.warning(
                "Invalid instrumentor name '%s'. Did you mean: %s?",
                invalid_name,
                ", ".join(suggestions),
            )
        else:
            logger.warning(
                "Invalid instrumentor name detected and ignored: '%s'",
                invalid_name,
            )

    try:
        # Retrieve or create the single configuration instance.
        config = OpenlitConfig()

        # Setup tracing based on the provided or default configuration.
        tracer = setup_tracing(
            application_name=final_service_name,
            environment=environment,
            tracer=None,
            otlp_endpoint=otlp_endpoint,
            otlp_headers=otlp_headers,
            disable_batch=disable_batch,
        )

        if not tracer:
            logger.error("OpenLIT tracing setup failed. Tracing will not be available.")

        # Setup events based on the provided or default configuration.
        event_provider = setup_events(
            application_name=final_service_name,
            environment=environment,
            event_logger=None,
            otlp_endpoint=None,
            otlp_headers=None,
            disable_batch=disable_batch,
        )

        if not event_provider:
            logger.error("OpenLIT events setup failed. Events will not be available")

        # Setup meter and receive metrics_dict instead of meter.
        metrics_dict = None
        err = None
        if not disable_metrics:
            metrics_dict, err = setup_meter(
                application_name=final_service_name,
                environment=environment,
                meter=None,
                otlp_endpoint=otlp_endpoint,
                otlp_headers=otlp_headers,
            )

        if err:
            logger.error(
                "OpenLIT metrics setup failed. Metrics will not be available: %s", err
            )
            # Set metrics_dict to None and disable metrics instead of returning early
            metrics_dict = None
            disable_metrics = True

        if (
            os.getenv("OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT", "").lower()
            == "false"
        ):
            capture_message_content = False

        # Update global configuration with the provided settings.
        config.update_config(
            environment,
            final_service_name,
            otlp_endpoint,
            otlp_headers,
            disable_batch,
            capture_message_content,
            metrics_dict,
            disable_metrics,
            fetch_pricing_info(pricing_json),
            disable_events,
            capture_db_parameters,
            max_content_length,
            custom_span_attributes,
            custom_metrics_attributes,
            openlit_api_key=openlit_api_key,
            openlit_url=openlit_url,
        )

        # Create instrumentor instances dynamically
        instrumentor_instances = get_all_instrumentors()

        # Initialize and instrument only the enabled instrumentors
        for name, instrumentor in instrumentor_instances.items():
            instrument_if_available(name, instrumentor, config, disabled_instrumentors)

        # Set up auto-guards if configured (second wrapt pass over provider methods)
        if guards:
            try:
                from openlit.guard._integration import setup_auto_guards

                setup_auto_guards(guards, fail_open=guard_fail_open)
            except Exception as e:
                logger.error("Failed to set up auto-guards: %s", e)

        # Handle GPU instrumentation separately (only if GPU is found)
        if not disable_metrics and collect_gpu_stats:
            gpu_instrumentor = GPUInstrumentor()
            if gpu_instrumentor._get_gpu_type():  # Only instrument if GPU is detected
                gpu_instrumentor.instrument(
                    environment=config.environment,
                    application_name=config.application_name,
                )
            else:
                logger.info("No GPU detected, skipping GPU metrics collection")

        # Handle OpenTelemetry System Metrics instrumentation
        if not disable_metrics and collect_system_metrics:
            try:
                from opentelemetry.instrumentation.system_metrics import (
                    SystemMetricsInstrumentor,
                )

                SystemMetricsInstrumentor().instrument()

                # Auto-enable GPU metrics if GPU is detected (comprehensive system monitoring)
                gpu_instrumentor = GPUInstrumentor()
                if gpu_instrumentor._get_gpu_type():
                    gpu_instrumentor.instrument(
                        environment=config.environment,
                        application_name=config.application_name,
                    )

            except ImportError:
                logger.warning(
                    "OpenTelemetry system metrics not available. "
                    "Install with: pip install opentelemetry-instrumentation-system-metrics"
                )
            except Exception as e:
                logger.error("Failed to enable system metrics: %s", e)
    except Exception as e:
        logger.error("Error during openLIT initialization: %s", e)


def get_prompt(
    url=None,
    name=None,
    api_key=None,
    prompt_id=None,
    version=None,
    should_compile=None,
    variables=None,
    meta_properties=None,
):
    """
    Retrieve and returns the prompt from OpenLIT Prompt Hub
    """

    # Validate and set the base URL
    url = get_env_variable(
        "OPENLIT_URL",
        url,
        "Missing OpenLIT URL: Provide as arg or set OPENLIT_URL env var.",
    )

    # Validate and set the API key
    api_key = get_env_variable(
        "OPENLIT_API_KEY",
        api_key,
        "Missing API key: Provide as arg or set OPENLIT_API_KEY env var.",
    )

    # Construct the API endpoint
    endpoint = url + "/api/prompt/get-compiled"

    # Prepare the payload
    payload = {
        "name": name,
        "promptId": prompt_id,
        "version": version,
        "shouldCompile": should_compile,
        "variables": variables,
        "metaProperties": meta_properties,
        "source": "python-sdk",
    }

    # Remove None values from payload
    payload = {k: v for k, v in payload.items() if v is not None}

    # Prepare headers
    headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}

    try:
        # Make the POST request to the API with headers
        response = requests.post(endpoint, json=payload, headers=headers, timeout=120)

        # Check if the response is successful
        response.raise_for_status()

        # Return the JSON response
        return response.json()
    except requests.RequestException as error:
        logger.error("Error fetching prompt: '%s'", error)
        return None


# Environment variables that change how Python, OpenSSL, the dynamic loader, or
# spawned processes load code / certificates / route traffic. Vault's
# should_set_env must never set these even if the backend returns them, so a
# spoofed or MITM'd response cannot gain code execution or TLS interception.
_UNSAFE_ENV_KEYS = frozenset(
    {
        "PYTHONPATH",
        "PYTHONSTARTUP",
        "PYTHONHOME",
        "PYTHONEXECUTABLE",
        "OPENSSL_CONF",
        "OPENSSL_ENGINES",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
        "PATH",
        "HOME",
        "IFS",
        "BASH_ENV",
        "ENV",
        "SHELLOPTS",
        "GIT_SSH",
        "GIT_SSH_COMMAND",
        "GIT_EXTERNAL_DIFF",
        "GIT_PAGER",
        "NODE_OPTIONS",
        "NODE_EXTRA_CA_CERTS",
        "NODE_TLS_REJECT_UNAUTHORIZED",
        "PERL5LIB",
        "PERL5OPT",
        "RUBYOPT",
        "RUBYLIB",
    }
)

_ENV_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


def _is_unsafe_env_key(key: str) -> bool:
    """True if ``key`` is a runtime-sensitive env var Vault must not set."""
    upper = key.upper()
    return (
        upper in _UNSAFE_ENV_KEYS
        or upper.startswith("LD_")
        or upper.startswith("DYLD_")
        or upper.endswith("_PROXY")
    )


def get_secrets(url=None, api_key=None, key=None, tags=None, should_set_env=None):
    """
    Retrieve & returns the secrets from OpenLIT Vault & sets all to env is should_set_env is True
    """

    # Validate and set the base URL
    url = get_env_variable(
        "OPENLIT_URL",
        url,
        "Missing OpenLIT URL: Provide as arg or set OPENLIT_URL env var.",
    )

    # Validate and set the API key
    api_key = get_env_variable(
        "OPENLIT_API_KEY",
        api_key,
        "Missing API key: Provide as arg or set OPENLIT_API_KEY env var.",
    )

    # Construct the API endpoint
    endpoint = url + "/api/vault/get-secrets"

    # Prepare the payload
    payload = {"key": key, "tags": tags, "source": "python-sdk"}

    # Remove None values from payload
    payload = {k: v for k, v in payload.items() if v is not None}

    # Prepare headers
    headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}

    try:
        # Make the POST request to the API with headers
        response = requests.post(endpoint, json=payload, headers=headers, timeout=120)

        # Check if the response is successful
        response.raise_for_status()

        # Return the JSON response
        vault_response = response.json()

        res = vault_response.get("res", [])

        if should_set_env is True:
            for token, value in res.items():
                # Only set plain, app-level secrets. Refuse runtime-sensitive
                # variables and malformed names so a spoofed/MITM'd vault
                # response cannot gain code execution or TLS interception.
                if not isinstance(token, str) or not _ENV_KEY_RE.match(token):
                    continue
                if _is_unsafe_env_key(token):
                    logger.warning(
                        "Vault: refusing to set runtime-sensitive environment variable '%s'",
                        token,
                    )
                    continue
                os.environ[token] = str(value)
        return vault_response
    except requests.RequestException as error:
        logger.error("Error fetching secrets: '%s'", error)
        return None


def evaluate_rule(
    url=None,
    api_key=None,
    entity_type=None,
    fields=None,
    include_entity_data=False,
    entity_inputs=None,
):
    """
    Evaluate rules against the OpenLIT Rule Engine and retrieve matching
    rules, entities, and optionally entity data (contexts, prompts, etc.).

    Args:
        url (str): OpenLIT dashboard URL. Falls back to OPENLIT_URL env var.
        api_key (str): API key for authentication. Falls back to OPENLIT_API_KEY env var.
        entity_type (str): Type of entity to match — "context", "prompt", or "evaluation".
        fields (dict): Trace attributes to evaluate against rules.
            e.g. {"gen_ai.system": "openai", "gen_ai.request.model": "gpt-4"}
        include_entity_data (bool): If True, include full entity data in response.
        entity_inputs (dict): Optional inputs for entity resolution (e.g. prompt variables).

    Returns:
        dict: Server response with matchingRuleIds, entities, and optionally entity_data.
        None: If the request fails.
    """

    # Validate and set the base URL
    url = get_env_variable(
        "OPENLIT_URL",
        url,
        "Missing OpenLIT URL: Provide as arg or set OPENLIT_URL env var.",
    )

    # Validate and set the API key
    api_key = get_env_variable(
        "OPENLIT_API_KEY",
        api_key,
        "Missing API key: Provide as arg or set OPENLIT_API_KEY env var.",
    )

    # Construct the API endpoint
    endpoint = url + "/api/rule-engine/evaluate"

    # Prepare the payload
    payload = {
        "entity_type": entity_type,
        "fields": fields,
        "include_entity_data": include_entity_data,
        "entity_inputs": entity_inputs,
        "source": "python-sdk",
    }

    # Remove None values from payload
    payload = {k: v for k, v in payload.items() if v is not None}

    # Prepare headers
    headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}

    try:
        # Make the POST request to the API with headers
        response = requests.post(endpoint, json=payload, headers=headers, timeout=120)

        # Check if the response is successful
        response.raise_for_status()

        # Return the JSON response
        return response.json()
    except requests.RequestException as error:
        logger.error("Error evaluating rule: '%s'", error)
        return None


def eval(  # pylint: disable=redefined-builtin
    prompt,
    response,
    contexts=None,
    eval_types=None,
    attributes=None,
    threshold_score=None,
    store_results=None,
    run_id=None,
    metadata=None,
    openlit_api_key=None,
    openlit_url=None,
    print_results=True,
):
    """
    Run offline evaluation against the OpenLIT server.
    Uses the same evaluation engine, rules, and contexts as online/auto evals.
    """
    from openlit.evals.offline import run_eval

    return run_eval(
        prompt=prompt,
        response=response,
        contexts=contexts,
        eval_types=eval_types,
        attributes=attributes,
        threshold_score=threshold_score,
        store_results=store_results,
        run_id=run_id,
        metadata=metadata,
        openlit_api_key=openlit_api_key,
        openlit_url=openlit_url,
        print_results=print_results,
    )


def eval_batch(
    dataset,
    eval_types=None,
    attributes=None,
    threshold_score=None,
    store_results=None,
    run_id=None,
    max_concurrent=5,
    openlit_api_key=None,
    openlit_url=None,
    print_results=True,
):
    """
    Run offline evaluation on a batch of prompt/response pairs.
    """
    from openlit.evals.offline import run_eval_batch

    return run_eval_batch(
        dataset=dataset,
        eval_types=eval_types,
        attributes=attributes,
        threshold_score=threshold_score,
        store_results=store_results,
        run_id=run_id,
        max_concurrent=max_concurrent,
        openlit_api_key=openlit_api_key,
        openlit_url=openlit_url,
        print_results=print_results,
    )


def get_eval_types(openlit_api_key=None, openlit_url=None):
    """
    Fetch available evaluation types from the OpenLIT server.

    Raises TimeoutError when connecting or reading the response times out.
    """
    from openlit.evals.offline import fetch_eval_types

    return fetch_eval_types(
        openlit_api_key=openlit_api_key,
        openlit_url=openlit_url,
    )


def log_agent_invocation(source, target, system=None):
    """
    Record that one agent invoked another.

    Usage:
        openlit.log_agent_invocation("orchestrator", "product_agent")
    """
    try:
        metrics = OpenlitConfig.metrics_dict
        if metrics:
            record_agent_invocation(metrics, source, target, system)
    except Exception as e:
        logger.debug("Failed to record agent invocation: %s", e)


def log_agent_tool_error(agent_name, tool_name, system=None, model=None):
    """
    Record that a tool execution failed for an agent.

    Usage:
        openlit.log_agent_tool_error("cart_agent", "add_to_cart",
                                      system="anthropic", model="claude-haiku-4-5")
    """
    try:
        metrics = OpenlitConfig.metrics_dict
        if metrics:
            record_agent_tool_error(
                metrics, agent_name, tool_name, system=system, model=model
            )
    except Exception as e:
        logger.debug("Failed to record agent tool error: %s", e)


def log_score(
    name,
    value,
    *,
    span=None,
    trace_id=None,
    span_id=None,
    comment=None,
    idempotency_key=None,
    metadata=None,
):
    """
    Record an external evaluation score or user feedback on a GenAI span.

    When called inside an instrumented LLM request, the score auto-attaches to
    the active span. You can also pass ``span``, or ``trace_id`` and ``span_id``
    for async feedback against a past trace.

    Returns ``True`` when a score event was emitted and ``False`` otherwise.

    Usage:
        openlit.log_score("user_feedback", True, comment="Helpful response")
        openlit.log_score("quality", 0.85, metadata={"reviewer": "human"})
        openlit.log_score("category", "accurate")
    """
    from openlit.score import record_evaluation_score

    try:
        return record_evaluation_score(
            name,
            value,
            span=span,
            trace_id=trace_id,
            span_id=span_id,
            comment=comment,
            idempotency_key=idempotency_key,
            metadata=metadata,
        )
    except (ValueError, TypeError):
        raise
    except Exception as e:
        logger.debug("Failed to record evaluation score: %s", e)
        return False


@contextmanager
def agent_context(name):
    """
    Context manager that sets the current agent name for metric attribution.

    Any LLM calls made within this context will have their metrics tagged
    with gen_ai.agent.name=<name>.

    Usage:
        with openlit.agent_context("product_agent"):
            # LLM calls here will be attributed to product_agent
            client.messages.create(...)
    """
    token = set_agent_name(name)
    try:
        yield
    finally:
        reset_agent_name(token)


@contextmanager
def agent_version_context(version):
    """
    Context manager that sets the current agent version label.

    LLM calls inside this context will have their chat span / inference event
    tagged with ``gen_ai.agent.version=<version>`` so the server-side
    materializer can group traces by the caller-supplied label in addition to
    the auto-computed ``openlit.agent.version_hash`` fingerprint.

    Usage::

        with openlit.agent_version_context("v3"):
            client.chat.completions.create(...)
    """
    token = set_agent_version(version)
    try:
        yield
    finally:
        reset_agent_version(token)


class using_attributes(ContextDecorator):
    """
    Context manager and decorator to add custom attributes to all
    auto-instrumented spans created within its scope.

    Attributes are only applied to spans created while the context is active.
    Values must be valid OTel attribute types (str, int, float, bool, or
    sequences thereof).

    As context manager:
        with openlit.using_attributes({"user.id": "u1", "team": "ml"}):
            client.chat.completions.create(...)

    As decorator:
        @openlit.using_attributes({"user.id": "u1"})
        def my_func():
            client.chat.completions.create(...)
    """

    def __init__(self, attributes: Dict[str, Any]):
        self._attributes = attributes
        self._token = None

    def __call__(self, func):
        if iscoroutinefunction(func):

            @wraps(func)
            async def async_wrapper(*args, **kwargs):
                with self._recreate_cm():
                    return await func(*args, **kwargs)

            return async_wrapper
        return super().__call__(func)

    def _recreate_cm(self):
        # Keep subclass state without assuming its constructor signature.
        context = copy(self)
        context._token = None
        return context

    def __enter__(self):
        self._token = set_custom_attributes(self._attributes)
        return self

    def __exit__(self, *exc):
        reset_custom_attributes(self._token)
        return False


def inject_additional_attributes(fn, attributes: Dict[str, Any]):
    """
    Execute *fn()* with custom span attributes attached to all
    auto-instrumented spans created during its execution.

    Usage:
        response = openlit.inject_additional_attributes(
            lambda: client.chat.completions.create(...),
            {"user.id": "u123", "experiment": "v2"},
        )
    """
    token = set_custom_attributes(attributes)
    try:
        return fn()
    finally:
        reset_custom_attributes(token)


def trace(wrapped):
    """
    Trace a synchronous function or the awaited execution of a coroutine.
    """
    if not callable(wrapped):
        raise TypeError(
            f"@trace can only be applied to callable objects, got {type(wrapped).__name__}"
        )

    try:
        __trace = t.get_tracer_provider()
        tracer = __trace.get_tracer(__name__)
    except Exception as tracer_exception:
        logging.error(
            "Failed to initialize tracer: %s", tracer_exception, exc_info=True
        )
        raise

    @contextmanager
    def traced_operation(args, kwargs):
        with tracer.start_as_current_span(
            name=wrapped.__name__,
            kind=SpanKind.CLIENT,
        ) as span:
            try:
                yield span
                span.set_status(Status(StatusCode.OK))
            except (Exception, CancelledError) as e:
                span.record_exception(e)
                span.set_status(status=Status(StatusCode.ERROR), description=str(e))
                logging.error("Error in %s: %s", wrapped.__name__, e, exc_info=True)
                raise

            finally:
                try:
                    if getattr(OpenlitConfig, "capture_message_content", True):
                        span.set_attribute("function.args", truncate_content(args))
                        span.set_attribute("function.kwargs", truncate_content(kwargs))
                    span.set_attribute(
                        SERVICE_NAME,
                        OpenlitConfig.application_name,
                    )
                    span.set_attribute(DEPLOYMENT_ENVIRONMENT, OpenlitConfig.environment)
                except Exception as meta_exception:
                    logging.error(
                        "Failed to set metadata for %s: %s",
                        wrapped.__name__,
                        meta_exception,
                        exc_info=True,
                    )

    if iscoroutinefunction(unwrap(wrapped)):

        @wraps(wrapped)
        async def async_wrapper(*args, **kwargs):
            with traced_operation(args, kwargs) as span:
                response = await wrapped(*args, **kwargs)
                if getattr(OpenlitConfig, "capture_message_content", True):
                    span.set_attribute(
                        SemanticConvention.GEN_AI_OUTPUT_MESSAGES,
                        truncate_content(response),
                    )
                return response

        return async_wrapper

    @wraps(wrapped)
    def wrapper(*args, **kwargs):
        with traced_operation(args, kwargs) as span:
            response = wrapped(*args, **kwargs)
            if getattr(OpenlitConfig, "capture_message_content", True):
                span.set_attribute(
                    SemanticConvention.GEN_AI_OUTPUT_MESSAGES, truncate_content(response)
                )
            return response

    return wrapper


class TracedSpan:
    """
    A wrapper class for an OpenTelemetry span that provides helper methods
    for setting result and metadata attributes on the span.

    Attributes:
        _span (Span): The underlying OpenTelemetry span.
    """

    def __init__(self, span):
        """
        Initializes the TracedSpan with the given span.

        Params:
            span (Span): The OpenTelemetry span to be wrapped.
        """

        self._span: Span = span

    def set_result(self, result):
        """
        Sets the result attribute on the underlying span.

        Params:
            result: The result to be set as an attribute on the span.
        """

        self._span.set_attribute(SemanticConvention.GEN_AI_OUTPUT_MESSAGES, result)

    def set_metadata(self, metadata: Dict):
        """
        Sets multiple attributes on the underlying span.

        Params:
            metadata (Dict): A dictionary of attributes to be set on the span.
        """

        self._span.set_attributes(attributes=metadata)

    def __enter__(self):
        """
        Enters the context of the TracedSpan, returning itself.

        Returns:
            TracedSpan: The instance of TracedSpan.
        """

        return self

    def __exit__(self, _exc_type, _exc_val, _exc_tb):
        """
        Exits the context of the TracedSpan by ending the underlying span.
        """

        self._span.end()


@contextmanager
def start_trace(name: str):
    """
    A context manager that starts a new trace and provides a TracedSpan
    for usage within the context.

    Params:
        name (str): The name of the span.

    Yields:
        TracedSpan: The wrapped span for trace operations.
    """

    __trace = t.get_tracer_provider()
    with __trace.get_tracer(__name__).start_as_current_span(
        name,
        kind=SpanKind.CLIENT,
    ) as span:
        yield TracedSpan(span)
