"""
Centralized configuration for OpenLIT CLI

This module defines all openlit.init() parameters and their corresponding
CLI arguments and environment variables in one place to ensure consistency.
"""

import json
import logging
import os
from typing import Any

logger = logging.getLogger(__name__)

CONTENT_MODES = frozenset({"no_content", "span_only", "event_only", "span_and_event"})


# Centralized parameter configuration - SINGLE SOURCE OF TRUTH
# Add new parameters here ONLY - they will automatically appear in both CLI and openlit.init()
PARAMETER_CONFIG = {
    "environment": {
        "default": None,
        # Part of a standard variable, which init() and the CLI treat as such.
        "resource_attribute": "deployment.environment.name",
        "cli_help": "Deployment environment",
        "cli_type": str,
    },
    "service_name": {
        "default": None,
        "env_var": "OTEL_SERVICE_NAME",
        "cli_help": "Service name for tracing",
        "cli_type": str,
    },
    "otlp_endpoint": {
        "default": None,
        "env_var": "OTEL_EXPORTER_OTLP_ENDPOINT",
        "cli_help": "OTLP endpoint for exporter",
        "cli_type": str,
    },
    "otlp_headers": {
        "default": None,
        "env_var": "OTEL_EXPORTER_OTLP_HEADERS",
        "cli_help": "OTLP headers as key=value pairs, separated by commas",
        "cli_type": str,
    },
    "disable_batch": {
        "default": False,
        "env_var": "OPENLIT_DISABLE_BATCH",
        "cli_help": "Disable batch span processing",
        "cli_type": bool,
    },
    "capture_message_content": {
        "default": True,
        "env_var": "OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT",
        # The name OpenTelemetry's released packages read.
        "other_env_var": "OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT",
        "cli_help": "Record prompts and responses. Also takes a mode: span_only, event_only or span_and_event",
        "cli_type": bool,
        "parser": "content",
        "has_negation": True,  # Supports --no_capture_message_content
    },
    "disabled_instrumentors": {
        "default": None,
        "env_var": "OTEL_PYTHON_DISABLED_INSTRUMENTATIONS",
        "cli_help": "Comma-separated list of instrumentors to disable",
        "cli_type": str,
        "parser": "csv",  # Special handling needed
    },
    "disable_metrics": {
        "default": False,
        "env_var": "OPENLIT_DISABLE_METRICS",
        "cli_help": "Disable metrics collection",
        "cli_type": bool,
    },
    "disable_events": {
        "default": False,
        "env_var": "OPENLIT_DISABLE_EVENTS",
        "cli_help": "Disable OTel Logger event emission",
        "cli_type": bool,
    },
    "disable_token_estimates": {
        "default": False,
        "env_var": "OPENLIT_DISABLE_TOKEN_ESTIMATES",
        "cli_help": "Record no token counts for calls whose provider gives none",
        "cli_type": bool,
    },
    "pricing_json": {
        "default": None,
        "env_var": "OPENLIT_PRICING_JSON",
        "cli_help": "File path or URL to pricing JSON",
        "cli_type": str,
    },
    "collect_gpu_stats": {
        "default": False,
        "env_var": "OPENLIT_COLLECT_GPU_STATS",
        "cli_help": "Enable GPU statistics collection",
        "cli_type": bool,
    },
    "collect_system_metrics": {
        "default": False,
        "env_var": "OPENLIT_COLLECT_SYSTEM_METRICS",
        "cli_help": "Enable comprehensive system metrics (CPU, memory, disk, network, GPU if detected)",
        "cli_type": bool,
    },
    "capture_db_parameters": {
        "default": False,
        "env_var": "OPENLIT_CAPTURE_DB_PARAMETERS",
        "cli_help": "Capture database query parameters in OTel per-key format (security risk - may expose sensitive data)",
        "cli_type": bool,
    },
    "max_content_length": {
        "default": None,
        "env_var": "OPENLIT_MAX_CONTENT_LENGTH",
        "cli_help": "Maximum character length for captured content (None = no limit)",
        "cli_type": int,
    },
    "redact_content": {
        "default": False,
        "env_var": "OPENLIT_REDACT_CONTENT",
        "cli_help": 'Hide secrets and personal data in what is recorded. Also takes extra patterns as JSON: {"label": "regex"}',
        "cli_type": str,
        "parser": "flag_or_object",
    },
    "custom_attributes": {
        "default": None,
        "env_var": "OPENLIT_CUSTOM_ATTRIBUTES",
        "cli_help": 'Attributes to add to every span and event, attributes as JSON object (e.g. \'{"team": "ml"}\')',
        "cli_type": str,
        "parser": "json_object",  # Must decode to a dict; other shapes are rejected
    },
    "custom_metrics_attributes": {
        "default": None,
        "env_var": "OPENLIT_CUSTOM_METRICS_ATTRIBUTES",
        "cli_help": 'Custom metrics attributes as JSON object (e.g. \'{"team": "ml"}\')',
        "cli_type": str,
        "parser": "json_object",  # Must decode to a dict; other shapes are rejected
    },
}


def positive_whole(value: Any, name: str) -> int | None:
    """Return a positive whole number, or warn about what is not one."""
    if isinstance(value, int) and not isinstance(value, bool) and value > 0:
        return value
    logger.warning("Ignoring %s: %r is not a positive whole number", name, value)
    return None


def parse_env_value(param_name: str, env_value: str) -> Any:
    """Parse environment variable value based on parameter configuration."""
    config = PARAMETER_CONFIG.get(param_name, {})
    parser = config.get("parser")
    cli_type = config.get("cli_type", str)

    if parser == "content":
        lowered = env_value.strip().lower()
        if lowered in CONTENT_MODES:
            return lowered
        return lowered in {"true", "1", "yes"}
    if cli_type is bool:
        return env_value.lower() in {"true", "1", "yes"}
    if cli_type is int:
        try:
            value: Any = int(env_value)
        except ValueError:
            value = env_value
        return positive_whole(value, config["env_var"])
    if parser == "json_object" or (
        parser == "flag_or_object" and env_value.lstrip().startswith("{")
    ):
        # Values that are consumed as attribute mappings (iterated with
        # .items()) must decode to a JSON object. Anything else - invalid JSON
        # or a valid array/string/number/bool/null - is rejected with a warning
        # instead of being passed through and crashing later.
        env_var = config.get("env_var", param_name)
        try:
            parsed_value = json.loads(env_value)
        except json.JSONDecodeError as exc:
            logger.warning(
                "Ignoring %s: value is not valid JSON (%s)", env_var, exc.msg
            )
            return None
        if not isinstance(parsed_value, dict):
            logger.warning(
                'Ignoring %s: expected a JSON object such as {"key": "value"}, got %s',
                env_var,
                type(parsed_value).__name__,
            )
            return None
        return parsed_value
    if parser == "flag_or_object" and not env_value.lstrip().startswith("{"):
        return env_value.strip().lower() in {"true", "1", "yes"}
    if parser == "csv":
        return [item.strip() for item in env_value.split(",") if item.strip()]
    return env_value


def build_config_from_environment() -> dict[str, Any]:
    """Build OpenLIT configuration from environment variables."""
    config = {}

    for param_name, param_config in PARAMETER_CONFIG.items():
        env_var = param_config.get("env_var")
        if not env_var:
            continue

        env_value = os.environ.get(env_var) or os.environ.get(
            param_config.get("other_env_var", "")
        )
        if env_value:
            parsed_value = parse_env_value(param_name, env_value)
            if parsed_value is not None:
                config[param_name] = parsed_value

    return config
