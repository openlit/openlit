# pylint: disable=bare-except, broad-exception-caught
"""
This module has functions to calculate model costs based on tokens and to fetch pricing information.
"""

import asyncio
import hashlib
import inspect
import os
import json
import logging
import ntpath
from collections import OrderedDict
from contextvars import ContextVar
from functools import lru_cache
from urllib.parse import urlparse
from typing import Any, Dict, List, Optional, Tuple, Union
import math
import requests
from opentelemetry.sdk.resources import (
    SERVICE_NAME,
    TELEMETRY_SDK_NAME,
    DEPLOYMENT_ENVIRONMENT,
)
from opentelemetry import context as context_api
from opentelemetry.trace import Status, StatusCode
from opentelemetry._logs import LogRecord
from openlit.semcov import SemanticConvention
from openlit._config import OpenlitConfig, normalize_max_content_length

# Shared LangChain/LangGraph message-type → OTel GenAI semantic convention role mapping.
# Both the LangChain and LangGraph instrumentations use these types; centralising here
# prevents the two copies from drifting apart.
LANGCHAIN_ROLE_MAPPING: Dict[str, str] = {
    "human": "user",
    "ai": "assistant",
    "tool": "tool",
    "function": "tool",
    "system": "system",
}

# ContextVar for propagating agent name from agent frameworks to LLM instrumentors.
# Set by framework instrumentors (CrewAI, PydanticAI, etc.) or via the public
# openlit.set_agent_name() API so that downstream LLM call metrics are tagged
# with gen_ai.agent.name without requiring changes to every LLM instrumentor.
_current_agent_name: ContextVar[Optional[str]] = ContextVar(
    "openlit_agent_name", default=None
)

# ContextVar for a user-supplied agent version label. When set via
# openlit.set_agent_version(), provider wrappers will write the label to
# `gen_ai.agent.version` on every chat span / inference event so that the
# server-side materializer can group traces by the user's preferred label
# instead of (or in addition to) the auto-computed
# `openlit.agent.version_hash` fingerprint.
_current_agent_version: ContextVar[Optional[str]] = ContextVar(
    "openlit_agent_version", default=None
)

# When True, a framework instrumentor (LangChain, LiteLLM, etc.) owns the LLM
# chat span.  Provider-level instrumentors (OpenAI, Anthropic, ...) should skip
# creating their own span and instead let the framework span be the single
# source of truth.
_framework_llm_span_active: ContextVar[bool] = ContextVar(
    "openlit_framework_llm_span_active", default=False
)

# Prevents duplicate spans when both `litellm` and `litellm.main` are
# wrapped.  The outer wrapper sets this; the inner one checks and skips.
_litellm_span_active: ContextVar[bool] = ContextVar(
    "openlit_litellm_span_active", default=False
)

# Set by the LangGraph wrapper before calling wrapped() so the LangChain
# callback handler knows to skip its own top-level graph invocation span
# (which would duplicate the LangGraph wrapper span).
_langgraph_wrapper_active: ContextVar[bool] = ContextVar(
    "openlit_langgraph_wrapper_active", default=False
)

# Before inspect.markcoroutinefunction (Python 3.12), libraries such as asgiref
# marked sync callables that return awaitables with this attribute.
# asyncio.iscoroutinefunction honours it and inspect.iscoroutinefunction does
# not, so is_coroutine_function checks it too.
_LEGACY_COROUTINE_MARKER = getattr(asyncio.coroutines, "_is_coroutine", None)


def is_coroutine_function(func) -> bool:
    """
    Same answer as the deprecated asyncio.iscoroutinefunction, without its
    DeprecationWarning on Python 3.14+: inspect.iscoroutinefunction, plus the
    legacy _is_coroutine marker.
    """
    if inspect.iscoroutinefunction(func):
        return True
    return (
        _LEGACY_COROUTINE_MARKER is not None
        and getattr(func, "_is_coroutine", None) is _LEGACY_COROUTINE_MARKER
    )


# User-supplied custom span attributes propagated via context managers,
# decorators, or the inject_additional_attributes() helper.
_custom_span_attributes: ContextVar[Optional[Dict[str, Any]]] = ContextVar(
    "openlit_custom_span_attributes", default=None
)


def set_framework_llm_active():
    """Set by framework LLM callbacks; returns a token to reset later."""
    return _framework_llm_span_active.set(True)


def reset_framework_llm_active(token):
    """Reset the framework LLM flag using the token from set_framework_llm_active.

    Tolerates tokens created in a different ``Context``: async framework
    callbacks (e.g. LangChain's ``@shielded``) run in a task with a copied
    context, where ``ContextVar.reset()`` raises ``ValueError``. Clearing the
    flag in the current context instead keeps cleanup from aborting span
    teardown (issue #1762).
    """
    try:
        _framework_llm_span_active.reset(token)
    except ValueError:
        _framework_llm_span_active.set(False)


def is_framework_llm_active() -> bool:
    """Check if a framework instrumentor is currently handling the LLM span."""
    return _framework_llm_span_active.get()


def set_litellm_span_active():
    """Set by LiteLLM wrapper; returns a token to reset later."""
    return _litellm_span_active.set(True)


def reset_litellm_span_active(token):
    """Reset the LiteLLM span flag using the token from set_litellm_span_active."""
    _litellm_span_active.reset(token)


def is_litellm_span_active() -> bool:
    """Check if a LiteLLM instrumentor is already handling this call."""
    return _litellm_span_active.get()


def set_langgraph_wrapper_active():
    """Set by LangGraph wrapper; returns a token to reset later."""
    return _langgraph_wrapper_active.set(True)


def reset_langgraph_wrapper_active(token):
    """Reset the LangGraph wrapper flag."""
    _langgraph_wrapper_active.reset(token)


def is_langgraph_wrapper_active() -> bool:
    """Check if a LangGraph wrapper span is active (to suppress duplicate callback span)."""
    return _langgraph_wrapper_active.get()


_langgraph_conversation_id: ContextVar[str] = ContextVar(
    "openlit_langgraph_conversation_id", default=""
)


def set_langgraph_conversation_id(conv_id):
    """Propagate the conversation ID from invoke_workflow to child node spans."""
    return _langgraph_conversation_id.set(conv_id)


def reset_langgraph_conversation_id(token):
    """Reset the conversation ID."""
    _langgraph_conversation_id.reset(token)


def get_langgraph_conversation_id() -> str:
    """Get the current conversation ID set by the workflow span."""
    return _langgraph_conversation_id.get()


# Set by _wrap_create_agent (LangChain instrumentor) so that
# wrap_compile (LangGraph instrumentor) does not emit a duplicate
# create_agent span when compile() is called internally.
_create_agent_active: ContextVar[bool] = ContextVar(
    "openlit_create_agent_active", default=False
)


def set_create_agent_active():
    """Set by create_agent wrapper; returns a token to reset later."""
    return _create_agent_active.set(True)


def reset_create_agent_active(token):
    """Reset the create_agent flag."""
    _create_agent_active.reset(token)


def is_create_agent_active() -> bool:
    """Check if a create_agent span is already being handled."""
    return _create_agent_active.get()


# Set up logging
logger = logging.getLogger(__name__)

# Tracks the last invalid max_content_length value that already produced a
# warning in truncate_content(), so repeated calls with the same invalid direct
# assignment do not flood logs.
_NO_WARNED_LIMIT = object()
_last_warned_invalid_limit: Any = _NO_WARNED_LIMIT


def truncate_content(text):
    """Return *text* as a string, optionally truncated to ``max_content_length``.

    By default (``max_content_length is None``), no truncation is applied.
    When ``OpenlitConfig.max_content_length`` is set to a positive integer,
    the string is truncated to that many characters with ``...`` appended.
    A value of ``0`` or ``-1`` explicitly disables truncation (same as None).
    Invalid values are ignored with a warning, so content is not truncated.
    """

    global _last_warned_invalid_limit

    s = str(text) if text is not None else ""

    raw_limit = getattr(OpenlitConfig, "max_content_length", None)
    is_new_invalid = (
        raw_limit is not None and raw_limit is not _last_warned_invalid_limit
    )
    limit = normalize_max_content_length(raw_limit, warn=is_new_invalid)
    if limit is None:
        _last_warned_invalid_limit = (
            raw_limit if raw_limit is not None else _NO_WARNED_LIMIT
        )
        return s
    _last_warned_invalid_limit = _NO_WARNED_LIMIT
    if 0 < limit < len(s):
        return s[:limit] + "..."
    return s


def extract_reasoning_content(payload, *field_names):
    """Return the first non-empty string reasoning field from *payload*.

    Defaults to OpenAI-compatible keys ``reasoning_content`` then ``reasoning``.
    Pass alternate keys (e.g. ``\"thinking\"``) for providers like Ollama.
    """
    if not isinstance(payload, dict):
        return ""
    keys = field_names or ("reasoning_content", "reasoning")
    for key in keys:
        value = payload.get(key)
        if isinstance(value, str) and value:
            return value
    return ""


def append_scope_reasoning(scope, text):
    """Append reasoning/thinking text onto ``scope._reasoning_content``."""
    if not text or not isinstance(text, str):
        return
    current = getattr(scope, "_reasoning_content", None)
    if not current:
        scope._reasoning_content = text
    else:
        scope._reasoning_content = current + text


def set_span_reasoning_content(span, scope, capture_message_content=True):
    """Set ``gen_ai.content.reasoning`` when content capture is enabled."""
    if not capture_message_content or span is None:
        return
    reasoning = getattr(scope, "_reasoning_content", None)
    if reasoning:
        span.set_attribute(
            SemanticConvention.GEN_AI_CONTENT_REASONING,
            truncate_content(reasoning),
        )


def extract_reasoning_tokens(usage, details_key):
    """Return reasoning tokens (a subset of output tokens) from a usage dict,
    or None when the provider did not report the details object.

    Works for both chat completions (``completion_tokens_details``) and the
    responses API (``output_tokens_details``). A missing or non-dict details
    object means "unknown" and stays distinguishable from an explicit
    ``reasoning_tokens: 0`` measurement (None vs 0): a reported 0 is a
    measurement, an absent object is an unknown, and the two must not collapse
    into the same value.
    """
    details = (usage or {}).get(details_key)
    if not isinstance(details, dict):
        return None
    value = details.get("reasoning_tokens")
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return None
    return value


def set_reasoning_subset_attributes(span, output_tokens, reasoning_tokens):
    """Emit reasoning-token attributes under the subset invariant.

    ``gen_ai.usage.reasoning.output_tokens`` is a facet of the output total,
    never an addend. Three states stay distinguishable:

    * provider reported a value (including an explicit 0): the facet is
      emitted, ``...output_tokens.reported`` is true, and the completed
      figure can be derived when the output total is available;
    * provider sent no details object: no facet value, marker false
      (unknown, not a guessed 0);
    * no usage at all (stream without include_usage): nothing emitted.

    The completed figure is output minus reasoning and lives under the
    ``gen_ai.usage.derived.*`` namespace so it can never be mistaken for a
    provider-reported number.
    """
    if reasoning_tokens is None:
        span.set_attribute(
            SemanticConvention.GEN_AI_USAGE_REASONING_OUTPUT_TOKENS_REPORTED,
            False,
        )
        return
    span.set_attribute(
        SemanticConvention.GEN_AI_USAGE_REASONING_OUTPUT_TOKENS_REPORTED,
        True,
    )
    span.set_attribute(
        SemanticConvention.GEN_AI_USAGE_REASONING_OUTPUT_TOKENS,
        reasoning_tokens,
    )
    # OpenLIT legacy alias (pre-OTel naming), kept for backward compat; only
    # nonzero values so legacy consumers see no behavior change.
    if reasoning_tokens > 0:
        span.set_attribute(
            SemanticConvention.GEN_AI_USAGE_REASONING_TOKENS,
            reasoning_tokens,
        )
    if output_tokens is not None:
        span.set_attribute(
            SemanticConvention.GEN_AI_USAGE_DERIVED_COMPLETED_OUTPUT_TOKENS,
            max(output_tokens - reasoning_tokens, 0),
        )


def truncate_message_content(messages):
    """Apply truncation to text content fields within OTel message structures.

    Walks the standard ``[{"role": ..., "parts": [{"type": "text", "content": ...}]}]``
    structure produced by ``build_input_messages`` / ``build_output_messages`` and
    applies ``truncate_content`` to every text ``content`` and tool-call ``response``
    field.  Operates in-place and returns *messages* for convenience.
    """
    if not isinstance(messages, list):
        return messages
    for msg in messages:
        if not isinstance(msg, dict):
            continue
        for part in msg.get("parts", []):
            if not isinstance(part, dict):
                continue
            if "content" in part and isinstance(part["content"], str):
                part["content"] = truncate_content(part["content"])
            if "response" in part and isinstance(part["response"], str):
                part["response"] = truncate_content(part["response"])
    return messages


def parse_exporters(env_var_name):
    """
    Parse comma-separated exporter names from environment variable.
    Returns None if not set (signals to use default behavior).

    Args:
        env_var_name: Name of the environment variable to parse

    Returns:
        List of exporter names (lowercase, stripped) or None if env var not set
    """
    exporters_str = os.getenv(env_var_name)
    if not exporters_str:
        return None
    return [e.strip().lower() for e in exporters_str.split(",") if e.strip()]


def response_as_dict(response):
    """
    Return parsed response as a dict
    """

    # pylint: disable=no-else-return
    if asyncio.iscoroutine(response):
        logger.warning("response_as_dict received an unawaited coroutine")
        return {}
    if isinstance(response, dict):
        return response
    if hasattr(response, "model_dump"):
        try:
            return response.model_dump(warnings=False)
        except TypeError:
            # Fallback for non-Pydantic v2 objects with model_dump method
            return response.model_dump()
    elif hasattr(response, "parse"):
        if inspect.iscoroutinefunction(response.parse):
            logger.warning("response.parse() is a coroutine function; skipping")
            return {}
        parsed = response.parse()
        if asyncio.iscoroutine(parsed):
            logger.warning(
                "response.parse() returned a coroutine; cannot await in sync context"
            )
            return {}
        return response_as_dict(parsed)
    else:
        return response


def get_env_variable(name, arg_value, error_message):
    """
    Retrieve an environment variable if the argument is not provided
    """

    if arg_value is not None:
        return arg_value
    value = os.getenv(name)
    if not value:
        logger.error(error_message)
        raise RuntimeError(error_message)
    return value


def general_tokens(text):
    """
    Calculate the number of tokens a given text would take up.

    Returns 0 for None or empty input to avoid a TypeError from len(None).
    """

    if text is None:
        return 0
    return math.ceil(len(text) / 2)


# Model makers whose own list prices may be used by ``_fallback_chat_pricing``.
# Hosts of open-weight models (Groq, Together AI, Fireworks AI) are left out so
# a self-hosted model served by Ollama or vLLM under the same id is never billed
# at a third party's rate.
_FALLBACK_PRICING_PROVIDERS = frozenset(
    {"anthropic", "openai", "google", "deepseek", "mistral", "xai", "cohere"}
)


def _load_llm_prices():
    """
    Import the optional ``llm-prices`` package, or return ``None``.

    It is a third-party pricing table, so it is an opt-in extra
    (``pip install "openlit[pricing]"``) pinned to one reviewed release rather
    than a required dependency every OpenLIT install pulls in and imports.
    Without it, models missing from ``pricing.json`` cost 0 as before.
    """

    try:
        import llm_prices  # pylint: disable=import-outside-toplevel
    except ImportError:
        return None
    return llm_prices


@lru_cache(maxsize=512)
def _fallback_chat_pricing(model):
    """
    Price a chat model that the OpenLIT pricing file does not list.

    Uses the optional ``llm-prices`` table (the ``pricing`` extra), which needs no network access and
    resolves dated snapshots, ``-latest`` ids, provider prefixes and Bedrock /
    Vertex ids. Returns an entry shaped like a ``pricing.json`` ``chat`` row
    (USD per 1K tokens, cache read and 5-minute cache write included when the
    provider lists them), or ``None`` when the model is unknown.
    """

    llm_prices = _load_llm_prices()
    if llm_prices is None:
        return None
    try:
        price = llm_prices.lookup(model)
    except Exception:
        return None
    if price is None or price.provider not in _FALLBACK_PRICING_PROVIDERS:
        return None
    if price.input is None or price.output is None:
        return None

    model_pricing = {
        "promptPrice": price.input / 1000,
        "completionPrice": price.output / 1000,
    }
    if price.cache_read is not None:
        model_pricing["cacheReadPrice"] = price.cache_read / 1000
    cache_write = price.cache_write.get("5m")
    if cache_write is not None:
        model_pricing["cacheCreationPrice"] = cache_write / 1000
    cache_write_1h = price.cache_write.get("1h")
    if cache_write_1h is not None:
        model_pricing["cacheCreation1hPrice"] = cache_write_1h / 1000
    return model_pricing


def _is_finite_pricing_number(value):
    """Return True for finite, non-boolean int/float values that fit in a float."""

    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def _apply_long_context_pricing(model_pricing, total_prompt_tokens):
    """
    Overlay a model's optional ``longContext`` rates when a request exceeds its threshold.

    Malformed long-context metadata (missing/boolean/non-numeric/oversized
    threshold, or negative/non-numeric/oversized rate fields) is ignored so bad
    pricing data falls back to the base rates instead of raising inside live
    tracing.
    """

    long_context = model_pricing.get("longContext")
    if not isinstance(long_context, dict):
        return model_pricing

    threshold = long_context.get("threshold")
    if (
        not _is_finite_pricing_number(threshold)
        or threshold <= 0
        or total_prompt_tokens <= threshold
    ):
        return model_pricing

    for key, value in long_context.items():
        if key == "threshold" or not key.endswith("Price"):
            continue
        if not _is_finite_pricing_number(value) or value < 0:
            return model_pricing

    return {**model_pricing, **long_context}


def get_cache_creation_1h_tokens(usage):
    """
    Return the tokens written to the 1-hour prompt cache, or None when unknown.

    Reads the TTL split that sits next to the cache-write total:
        * Anthropic Messages API (also the Claude Agent SDK):
          ``usage.cache_creation.ephemeral_1h_input_tokens``.
        * Bedrock Converse: ``usage.cacheDetails``, a list of
          ``{"ttl": "1h" | "5m", "inputTokens": n}``.

    None means the usage carries no 1-hour count, so a caller can keep a count
    it already has instead of replacing it with zero.
    """

    def _get(obj, key):
        if isinstance(obj, dict):
            return obj.get(key)
        return getattr(obj, key, None)

    try:
        if usage is None:
            return None
        split = _get(usage, "cache_creation")
        if split is not None:
            value = _get(split, "ephemeral_1h_input_tokens")
            return None if value is None else int(value or 0)
        details = _get(usage, "cacheDetails")
        if isinstance(details, (list, tuple)):
            return sum(
                int(_get(detail, "inputTokens") or 0)
                for detail in details
                if _get(detail, "ttl") == "1h"
            )
    except (TypeError, ValueError):
        pass
    return None


def get_chat_model_cost(
    model,
    pricing_info,
    prompt_tokens,
    completion_tokens,
    cache_read_tokens=0,
    cache_creation_tokens=0,
    prompt_tokens_include_cache=False,
    cache_creation_1h_tokens=0,
):
    """
    Retrieve the cost of processing for a given model based on prompt and tokens.

    Long-context pricing:
        When the model's pricing entry defines ``longContext`` with a positive
        numeric ``threshold`` and numeric rate overrides, requests whose total
        prompt length exceeds the threshold are billed at those long-context
        rates. The total prompt length always includes cache read and creation
        tokens (without double-counting them when ``prompt_tokens_include_cache``
        is ``True``). Missing or malformed metadata falls back to the base rates.

    Cache-aware pricing:
        When the model's pricing entry defines ``cacheReadPrice`` /
        ``cacheCreationPrice``, the matching cache tokens are billed at those
        rates instead of the regular prompt price.

    Cache write TTL:
        ``cache_creation_tokens`` is the total written to the cache.
        ``cache_creation_1h_tokens`` is the part of it written with a 1-hour
        TTL (Anthropic bills it at 2x input, a 5-minute write at 1.25x). That
        part is billed at ``cacheCreation1hPrice``, or at ``cacheCreationPrice``
        when the model has no 1-hour price, and the rest at
        ``cacheCreationPrice``.

    Token accounting differs across providers:
        * Some providers (e.g. the Anthropic native API) report
          ``prompt_tokens`` *exclusive* of cached tokens, so the cache tokens
          must simply be added on top -> keep ``prompt_tokens_include_cache``
          ``False`` (the default).
        * Others (e.g. LangChain's normalized ``usage_metadata``) report
          ``prompt_tokens`` as the *sum of all* input token types, already
          including cache read / creation tokens. Pass
          ``prompt_tokens_include_cache=True`` so the re-priced cache tokens are
          subtracted from the prompt base and never billed twice.

    Cache tokens are only ever re-priced (and, when inclusive, only ever
    subtracted) when a dedicated cache price exists. This keeps the result
    identical to the legacy behaviour for every model that has no cache pricing
    configured, regardless of the token-accounting convention.

    Offline fallback:
        A model missing from ``pricing_info`` (or every model, when the pricing
        file could not be fetched and ``pricing_info`` is empty) is priced from
        the optional ``llm-prices`` table, see ``_fallback_chat_pricing``.
        Entries in ``pricing_info`` always take precedence.
    """

    try:
        chat_pricing = (pricing_info or {}).get("chat") or {}
        model_pricing = chat_pricing.get(model)
        if model_pricing is None and "/" in model:
            model_pricing = chat_pricing.get(model.split("/", 1)[1])
        if model_pricing is None:
            model_pricing = _fallback_chat_pricing(model)
        if model_pricing is None:
            return 0

        cache_read_tokens = cache_read_tokens or 0
        cache_creation_tokens = cache_creation_tokens or 0

        total_prompt_tokens = prompt_tokens
        if not prompt_tokens_include_cache:
            total_prompt_tokens += cache_read_tokens + cache_creation_tokens
        model_pricing = _apply_long_context_pricing(
            model_pricing, total_prompt_tokens
        )

        billable_prompt_tokens = prompt_tokens
        cache_cost = 0.0

        if "cacheReadPrice" in model_pricing:
            cache_cost += (cache_read_tokens / 1000) * (
                model_pricing["cacheReadPrice"] or 0
            )
            if prompt_tokens_include_cache:
                billable_prompt_tokens -= cache_read_tokens

        write_1h_tokens = max(
            0, min(cache_creation_1h_tokens or 0, cache_creation_tokens)
        )
        write_5m_tokens = cache_creation_tokens - write_1h_tokens

        if "cacheCreationPrice" in model_pricing:
            cache_cost += (write_5m_tokens / 1000) * (
                model_pricing["cacheCreationPrice"] or 0
            )
            if prompt_tokens_include_cache:
                billable_prompt_tokens -= write_5m_tokens

        # A 1-hour write uses cacheCreation1hPrice. When that is missing or
        # null it falls back to cacheCreationPrice; with neither, the tokens
        # are left as before (no cache price, no re-pricing).
        write_1h_price = model_pricing.get("cacheCreation1hPrice")
        if write_1h_price is None and "cacheCreationPrice" in model_pricing:
            write_1h_price = model_pricing["cacheCreationPrice"] or 0
        if write_1h_price is not None:
            cache_cost += (write_1h_tokens / 1000) * write_1h_price
            if prompt_tokens_include_cache:
                billable_prompt_tokens -= write_1h_tokens

        billable_prompt_tokens = max(billable_prompt_tokens, 0)

        cost = (
            (billable_prompt_tokens / 1000) * model_pricing["promptPrice"]
            + (completion_tokens / 1000) * model_pricing["completionPrice"]
            + cache_cost
        )
    except Exception:
        cost = 0
    return cost


def get_embed_model_cost(model, pricing_info, prompt_tokens):
    """
    Retrieve the cost of processing for a given model based on prompt tokens.
    """

    try:
        embed_pricing = pricing_info["embeddings"]
        unit_cost = embed_pricing.get(model)
        if unit_cost is None and "/" in model:
            unit_cost = embed_pricing.get(model.split("/", 1)[1])
        if unit_cost is None:
            return 0
        cost = (prompt_tokens / 1000) * unit_cost
    except Exception:
        cost = 0
    return cost


def get_image_model_cost(model, pricing_info, size, quality):
    """
    Retrieve the cost of processing for a given model based on image size and quailty.
    """

    try:
        cost = pricing_info["images"][model][quality][size]
    except Exception:
        cost = 0
    return cost


def get_audio_model_cost(model, pricing_info, prompt, duration=None):
    """
    Retrieve the cost of processing for a given model based on prompt.
    """

    try:
        audio_pricing = pricing_info["audio"][model]
        if prompt:
            cost = (len(prompt) / 1000) * audio_pricing
        elif duration is not None:
            cost = duration * audio_pricing
        else:
            cost = 0
    except Exception:
        cost = 0
    return cost


def fetch_pricing_info(pricing_json=None):
    """
    Fetches pricing information from a specified URL or File Path.
    """

    if pricing_json:
        is_url = (
            bool(urlparse(pricing_json).scheme)
            and not ntpath.splitdrive(pricing_json)[0]
        )
        if is_url:
            pricing_url = pricing_json
        else:
            try:
                with open(pricing_json, mode="r", encoding="utf-8") as f:
                    return json.load(f)
            except FileNotFoundError:
                logger.error("Pricing information file not found: %s", pricing_json)
            except json.JSONDecodeError:
                logger.error("Error decoding JSON from file: %s", pricing_json)
            except Exception as file_err:
                logger.error(
                    "Unexpected error occurred while reading file: %s", file_err
                )
            return {}
    else:
        pricing_url = (
            "https://raw.githubusercontent.com/openlit/openlit/main/assets/pricing.json"
        )
    try:
        # Set a timeout of 10 seconds for both the connection and the read
        response = requests.get(pricing_url, timeout=20)
        response.raise_for_status()
        return response.json()
    except requests.HTTPError as http_err:
        logger.error("HTTP error occured while fetching pricing info: %s", http_err)
    except Exception as err:
        logger.error("Unexpected error occurred while fetching pricing info: %s", err)
    return {}


def handle_exception(span, e):
    """Handles Exception when LLM Function fails or trace creation fails."""

    span.record_exception(e)
    span.set_status(Status(StatusCode.ERROR))
    # OTel gen-ai: conditionally required error.type (low-cardinality identifier)
    try:
        error_type = type(e).__name__ or "_OTHER"
    except Exception:
        error_type = "_OTHER"
    span.set_attribute(SemanticConvention.ERROR_TYPE, error_type)


def safe_detach(token, attaching_task=None):
    """Detach an OTel context token only when it is safe to do so.

    A streaming wrapper's `__aexit__`/`__anext__` can run inside a *different*
    asyncio Task than the one that called `attach()` - e.g. when the caller
    abandons an async generator mid-iteration and asyncio's asyncgen GC hook
    later drives its `aclose()` in a fresh finalizer Task. `Token.reset()`
    requires the exact Context it was created in, so detaching from the wrong
    Task always raises ValueError - and there is nothing correct to do at
    that point: the attaching Task's Context object (and the stack frame we'd
    need to pop the token from) is not reachable from here. Skip the detach
    instead of attempting and swallowing the error, so this is a deliberate
    no-op rather than exception-driven control flow. The attaching Task's
    context reverts on its own once that Task completes, since contextvars
    are scoped per-Task and never shared across Tasks.

    Pass ``attaching_task`` (the Task active when ``attach()`` was called) to
    short-circuit async cross-Task exits before any detach is attempted.

    Important: ``opentelemetry.context.detach()`` catches all exceptions and
    logs them at ERROR (``Failed to detach context``), so it never re-raises
    ``ValueError`` to callers. This helper therefore detaches via the runtime
    context (``_RUNTIME_CONTEXT``) when available, so a genuine Context
    mismatch can be handled at DEBUG without polluting application logs.
    Sync callers may omit ``attaching_task`` and still avoid the ERROR path.
    """
    if attaching_task is not None:
        try:
            current_task = asyncio.current_task()
        except RuntimeError:
            current_task = None
        if current_task is not attaching_task:
            logger.debug(
                "safe_detach: skipping detach - called from Task %r but "
                "attach() ran in Task %r (likely an abandoned/GC-finalized "
                "stream); the attaching Task's context will revert on its "
                "own once that Task completes.",
                current_task,
                attaching_task,
            )
            return

    # Public context_api.detach() swallows exceptions and logs ERROR; use the
    # runtime Context so we can treat cross-Context Tokens as a quiet no-op.
    runtime = getattr(context_api, "_RUNTIME_CONTEXT", None)
    if runtime is not None:
        try:
            runtime.detach(token)
        except ValueError:
            logger.debug(
                "safe_detach: skipped detach; token was created in a "
                "different Context (attaching_task=%r).",
                attaching_task,
            )
        return

    context_api.detach(token)


def calculate_ttft(timestamps: List[float], start_time: float) -> float:
    """
    Calculate the time to the first tokens.
    """

    if timestamps:
        return timestamps[0] - start_time
    return 0.0


def calculate_tbt(timestamps: List[float]) -> float:
    """
    Calculate the average time between tokens.
    """

    if len(timestamps) > 1:
        time_diffs = [
            timestamps[i] - timestamps[i - 1] for i in range(1, len(timestamps))
        ]
        return sum(time_diffs) / len(time_diffs)
    return 0.0


def create_metrics_attributes(
    service_name: str,
    deployment_environment: str,
    operation: str,
    system: str,
    request_model: str,
    server_address: str,
    server_port: int,
    response_model: str,
    token_type: str = None,
    error_type: str = None,
    include_agent_name: bool = False,
) -> Dict[Any, Any]:
    """
    Returns OTel metrics attributes.

    Args:
        token_type: For gen_ai.client.token.usage metric only "input" and "output"
            are allowed per OTel GenAI semconv; do not use "reasoning" or "total".
        error_type: Optional error type for failed operations
        include_agent_name: When True, reads gen_ai.agent.name from the current
            context and adds it to the attributes. Only use for LLM completion
            metrics — not for embeddings, audio, or DB metrics.
    """

    attributes = {
        TELEMETRY_SDK_NAME: "openlit",
        SERVICE_NAME: service_name,
        DEPLOYMENT_ENVIRONMENT: deployment_environment,
        SemanticConvention.GEN_AI_OPERATION: operation,
        SemanticConvention.GEN_AI_PROVIDER_NAME: system,
        SemanticConvention.GEN_AI_REQUEST_MODEL: request_model,
        SemanticConvention.SERVER_ADDRESS: server_address,
        SemanticConvention.SERVER_PORT: server_port,
        SemanticConvention.GEN_AI_RESPONSE_MODEL: response_model or "",
    }

    # Propagate agent name from context if an agent framework set it.
    # Gated behind include_agent_name to avoid leaking onto embedding,
    # audio, or DB metrics that also call this function.
    if include_agent_name:
        agent_name = _current_agent_name.get()
        if agent_name:
            attributes[SemanticConvention.GEN_AI_AGENT_NAME] = agent_name

    # Add optional attributes for OTel compliance
    if token_type:
        attributes[SemanticConvention.GEN_AI_TOKEN_TYPE] = token_type
    if error_type:
        attributes[SemanticConvention.ERROR_TYPE] = error_type

    _apply_custom_metrics_attributes(attributes)

    return attributes


def _apply_custom_metrics_attributes(attributes: Dict[Any, Any]) -> None:
    """
    Merges user-defined custom_metrics_attributes from OpenlitConfig into the
    given attributes dict. Custom attributes cannot overwrite reserved core
    keys (service.name, telemetry.sdk.name, deployment.environment) to prevent
    accidental corruption of standard OTel resource attributes.
    """
    config = OpenlitConfig()
    if not config.custom_metrics_attributes:
        return

    reserved_keys = {TELEMETRY_SDK_NAME, SERVICE_NAME, DEPLOYMENT_ENVIRONMENT}
    for key, value in config.custom_metrics_attributes.items():
        if key not in reserved_keys:
            attributes[key] = value


def create_db_metrics_attributes(
    service_name: str,
    deployment_environment: str,
    db_system: str,
    db_operation: str,
    server_address: str,
    server_port: int,
) -> Dict[Any, Any]:
    """
    Returns OTel metrics attributes for database operations
    """

    attributes = {
        TELEMETRY_SDK_NAME: "openlit",
        SERVICE_NAME: service_name,
        DEPLOYMENT_ENVIRONMENT: deployment_environment,
        SemanticConvention.DB_SYSTEM_NAME: db_system,
        SemanticConvention.DB_OPERATION_NAME: db_operation,
        SemanticConvention.SERVER_ADDRESS: server_address,
        SemanticConvention.SERVER_PORT: server_port,
    }

    _apply_custom_metrics_attributes(attributes)

    return attributes


def _scheme_default_port(scheme: Any, fallback: int) -> int:
    """
    Port a URL without an explicit port connects to: 80 for http, 443 for https.
    Keeps the caller's default when the scheme is missing or unknown.
    """
    scheme = scheme.decode() if isinstance(scheme, bytes) else scheme
    return {"http": 80, "https": 443}.get(str(scheme).lower(), fallback) if scheme else fallback


def set_server_address_and_port(
    client_instance: Any, default_server_address: str, default_server_port: int
) -> Tuple[str, int]:
    """
    Determines and returns the server address and port based on the provided client's `base_url`,
    using defaults if none found or values are None.
    """

    # Try getting base_url from multiple potential attributes
    base_client = getattr(client_instance, "_client", None)
    base_url = getattr(base_client, "base_url", None)

    if not base_url:
        # Attempt to get endpoint from instance._config.endpoint if base_url is not set
        config = getattr(client_instance, "_config", None)
        base_url = getattr(config, "endpoint", None)

    if not base_url:
        # Attempt to get server_url from instance.sdk_configuration.server_url
        config = getattr(client_instance, "sdk_configuration", None)
        base_url = getattr(config, "server_url", None)

    if not base_url:
        # Attempt to get host from instance.config.host (used by Pinecone and other vector DBs)
        config = getattr(client_instance, "config", None)
        base_url = getattr(config, "host", None)

    if base_url:
        if isinstance(base_url, str):
            # Check if it's a full URL or just a hostname
            if base_url.startswith(("http://", "https://")):
                url = urlparse(base_url)
                server_address = url.hostname or default_server_address
                try:
                    url_port = url.port
                except ValueError:  # e.g. "http://host:99999"
                    # An invalid explicit port is not a portless URL, so do not
                    # infer a scheme port for it.
                    url_port = default_server_port
                server_port = (
                    url_port
                    if url_port is not None
                    else _scheme_default_port(url.scheme, default_server_port)
                )
            else:
                # If it's just a hostname (like Pinecone's case), use it directly
                server_address = base_url
                server_port = default_server_port
        else:  # base_url might not be a str; handle as an object.
            server_address = getattr(base_url, "host", None) or default_server_address
            port_attr = getattr(base_url, "port", None)
            server_port = (
                port_attr
                if port_attr is not None
                else _scheme_default_port(
                    getattr(base_url, "scheme", None), default_server_port
                )
            )
    else:  # no base_url or endpoint provided; use defaults.
        server_address = default_server_address
        server_port = default_server_port

    return server_address, server_port


PROVIDER_DEFAULT_ENDPOINTS = {
    "openai": ("api.openai.com", 443),
    "anthropic": ("api.anthropic.com", 443),
    "google": ("generativelanguage.googleapis.com", 443),
    "gcp.gemini": ("generativelanguage.googleapis.com", 443),
    "gcp.vertex_ai": ("aiplatform.googleapis.com", 443),
    "gcp.gen_ai": ("generativelanguage.googleapis.com", 443),
    "mistral_ai": ("api.mistral.ai", 443),
    "groq": ("api.groq.com", 443),
    "together": ("api.together.xyz", 443),
    "typesafe": ("api.typesafe.ai", 443),
    "fireworks": ("api.fireworks.ai", 443),
    "perplexity": ("api.perplexity.ai", 443),
    "deepinfra": ("api.deepinfra.com", 443),
    "aws.bedrock": ("bedrock-runtime.amazonaws.com", 443),
    "oci_genai": ("inference.generativeai.us-chicago-1.oci.oraclecloud.com", 443),
    "azure": ("openai.azure.com", 443),
    "azure.ai.openai": ("openai.azure.com", 443),
    "azure.ai.inference": ("inference.ai.azure.com", 443),
    "cohere": ("api.cohere.ai", 443),
    "ollama": ("localhost", 11434),
    "deepseek": ("api.deepseek.com", 443),
    "x_ai": ("api.x.ai", 443),
    "huggingface": ("api-inference.huggingface.co", 443),
    "ibm.watsonx.ai": ("us-south.ml.cloud.ibm.com", 443),
}


def get_server_address_for_provider(provider_name: str) -> Tuple[str, int]:
    """Return (server_address, server_port) for a provider name.

    Universal helper usable by any framework instrumentor (LangChain,
    LangGraph, CrewAI, etc.).  Returns ("", 0) for unknown providers.
    """
    return PROVIDER_DEFAULT_ENDPOINTS.get(provider_name, ("", 0))


def otel_event(name, attributes, body):
    """
    Returns an OpenTelemetry LogRecord representing an event.
    """

    base_attrs = dict(attributes) if attributes else {}
    global_attrs = OpenlitConfig.custom_span_attributes
    if global_attrs:
        for key, value in global_attrs.items():
            base_attrs.setdefault(key, value)
    context_attrs = _custom_span_attributes.get()
    if context_attrs:
        base_attrs.update(context_attrs)
    return LogRecord(  # pylint: disable=unexpected-keyword-arg
        attributes=base_attrs,
        body=body,
        event_name=name,
    )


def extract_and_format_input(messages):
    """
    Process a list of messages to extract content and categorize
    them into fixed roles like 'user', 'assistant', 'system', 'tool'.
    """

    fixed_roles = ["user", "assistant", "system", "tool", "developer"]
    formatted_messages = {
        role_key: {"role": "", "content": ""} for role_key in fixed_roles
    }

    # Check if input is a simple string
    if isinstance(messages, str):
        formatted_messages["user"] = {"role": "user", "content": messages}
        return formatted_messages

    for message in messages:
        message = response_as_dict(message)

        role = message.get("role")
        if role not in fixed_roles:
            continue

        content = message.get("content", "")

        # Prepare content as a string, handling both list and str
        if isinstance(content, list):
            content_str = ", ".join(str(item) for item in content)
        else:
            content_str = content

        # Set the role in the formatted message and concatenate content
        if not formatted_messages[role]["role"]:
            formatted_messages[role]["role"] = role

        if formatted_messages[role]["content"]:
            formatted_messages[role]["content"] += " " + content_str
        else:
            formatted_messages[role]["content"] = content_str

    return formatted_messages


# To be removed one the change to log events (from span events) is complete
def concatenate_all_contents(formatted_messages):
    """
    Concatenate all 'content' fields into a single strin
    """
    return " ".join(
        message_data["content"]
        for message_data in formatted_messages.values()
        if message_data["content"]
    )


def format_and_concatenate(messages):
    """
    Process a list of messages to extract content, categorize them by role,
    and concatenate all 'content' fields into a single string with role: content format.
    """

    formatted_messages = {}

    # Check if input is a simple string
    if isinstance(messages, str):
        formatted_messages["user"] = {"role": "user", "content": messages}
    elif isinstance(messages, list) and all(isinstance(m, str) for m in messages):
        # If it's a list of strings, each string is 'user' input
        user_content = " ".join(messages)
        formatted_messages["user"] = {"role": "user", "content": user_content}
    else:
        for message in messages:
            message = response_as_dict(message)
            role = message.get(
                "role", "unknown"
            )  # Default to 'unknown' if no role is specified
            content = message.get("content", "")

            # Initialize role in formatted messages if not present
            if role not in formatted_messages:
                formatted_messages[role] = {"role": role, "content": ""}

            # Handle list of dictionaries in content
            if isinstance(content, list):
                content_str = []
                for item in content:
                    if isinstance(item, dict):
                        # Collect text or other attributes as needed
                        text = item.get("text", "")
                        image_url = item.get("image_url", "")
                        content_str.append(text)
                        content_str.append(image_url)
                content_str = ", ".join(filter(None, content_str))
            else:
                content_str = content

            # Concatenate content
            if formatted_messages[role]["content"]:
                formatted_messages[role]["content"] += " " + content_str
            else:
                formatted_messages[role]["content"] = content_str

    # Concatenate role and content for all messages
    return " ".join(
        f"{message_data['role']}: {message_data['content']}"
        for message_data in formatted_messages.values()
        if message_data["content"]
    )


def set_span_cost(span, cost, currency="USD"):
    """
    Set gen_ai.usage.cost and gen_ai.usage.cost.currency on a span.

    OpenLIT prices every model in USD (assets/pricing.json), so the currency
    defaults to USD. A cost of None records neither attribute.
    """
    if cost is None or span is None:
        return
    span.set_attribute(SemanticConvention.GEN_AI_USAGE_COST, cost)
    span.set_attribute(SemanticConvention.GEN_AI_USAGE_COST_CURRENCY, currency)


def common_span_attributes(
    scope,
    gen_ai_operation,
    GEN_AI_PROVIDER_NAME,
    server_address,
    server_port,
    request_model,
    response_model,
    environment,
    application_name,
    is_stream,
    tbt,
    ttft,
    version,
):
    """
    Set common span attributes for both chat and RAG operations.
    """

    scope._span.set_attribute(TELEMETRY_SDK_NAME, "openlit")
    scope._span.set_attribute(SemanticConvention.GEN_AI_OPERATION, gen_ai_operation)
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_PROVIDER_NAME, GEN_AI_PROVIDER_NAME
    )
    scope._span.set_attribute(SemanticConvention.SERVER_ADDRESS, server_address)
    scope._span.set_attribute(SemanticConvention.SERVER_PORT, server_port)
    if request_model:
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_REQUEST_MODEL, request_model
        )
    if response_model:
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_RESPONSE_MODEL, response_model
        )
    scope._span.set_attribute(DEPLOYMENT_ENVIRONMENT, environment)
    scope._span.set_attribute(SERVICE_NAME, application_name)
    scope._span.set_attribute(SemanticConvention.GEN_AI_REQUEST_IS_STREAM, is_stream)
    scope._span.set_attribute(SemanticConvention.GEN_AI_SERVER_TBT, tbt)
    scope._span.set_attribute(SemanticConvention.GEN_AI_SERVER_TTFT, ttft)
    scope._span.set_attribute(SemanticConvention.GEN_AI_SDK_VERSION, version)
    _apply_custom_span_attributes(scope._span)


def record_completion_metrics(
    metrics,
    gen_ai_operation,
    GEN_AI_PROVIDER_NAME,
    server_address,
    server_port,
    request_model,
    response_model,
    environment,
    application_name,
    start_time,
    end_time,
    input_tokens,
    output_tokens,
    cost,
    tbt,
    ttft,
    error_type=None,
    is_stream=False,
    time_per_chunk_observations=None,
    record_zero_tokens=False,
):
    """
    Record completion metrics for the operation with proper OTel token type attributes.

    For gen_ai.client.token.usage, only gen_ai.token.type "input" and "output" are
    used per OTel GenAI semantic conventions; reasoning/total must not be recorded
    on this metric.

    Set record_zero_tokens when the caller distinguishes a provider's zero from
    missing usage (None). Other callers may use zero as their missing value.

    When the operation ended in an error, pass error_type so that
    gen_ai.client.operation.duration is recorded with error.type (OTel semconv
    conditionally required).

    When is_stream is True and ttft is set, records gen_ai.client.operation.time_to_first_chunk.
    When time_per_chunk_observations is provided (list of inter-chunk durations in seconds),
    records each on gen_ai.client.operation.time_per_output_chunk (streaming only).
    """

    # Base attributes without token type.
    # include_agent_name=True so that LLM completion metrics are tagged
    # with gen_ai.agent.name when called within an agent context.
    base_attributes = create_metrics_attributes(
        operation=gen_ai_operation,
        system=GEN_AI_PROVIDER_NAME,
        server_address=server_address,
        server_port=server_port,
        request_model=request_model,
        response_model=response_model,
        service_name=application_name,
        deployment_environment=environment,
        error_type=error_type,
        include_agent_name=True,
    )

    # Record token usage with proper token type (OTel compliant)
    if input_tokens or (record_zero_tokens and input_tokens == 0):
        input_attributes = {
            **base_attributes,
            SemanticConvention.GEN_AI_TOKEN_TYPE: SemanticConvention.GEN_AI_TOKEN_TYPE_INPUT,
        }
        metrics["genai_client_usage_tokens"].record(input_tokens, input_attributes)

    if output_tokens or (record_zero_tokens and output_tokens == 0):
        output_attributes = {
            **base_attributes,
            SemanticConvention.GEN_AI_TOKEN_TYPE: SemanticConvention.GEN_AI_TOKEN_TYPE_OUTPUT,
        }
        metrics["genai_client_usage_tokens"].record(output_tokens, output_attributes)

    # Operation duration
    metrics["genai_client_operation_duration"].record(
        end_time - start_time, base_attributes
    )

    # Client streaming metrics (OTel: only for streaming)
    if is_stream and ttft and "genai_client_time_to_first_chunk" in metrics:
        metrics["genai_client_time_to_first_chunk"].record(ttft, base_attributes)
    if time_per_chunk_observations and "genai_client_time_per_output_chunk" in metrics:
        for duration_sec in time_per_chunk_observations:
            metrics["genai_client_time_per_output_chunk"].record(
                duration_sec, base_attributes
            )

    # Server metrics
    if tbt:
        metrics["genai_server_tbt"].record(tbt, base_attributes)
    if ttft:
        metrics["genai_server_ttft"].record(ttft, base_attributes)

    # gen_ai.server.request.duration: server-side processing time
    if "genai_server_request_duration" in metrics:
        if (
            ttft is not None
            and tbt
            and output_tokens is not None
            and output_tokens >= 1
        ):
            server_duration = ttft + tbt * (output_tokens - 1)
        else:
            server_duration = end_time - start_time
        metrics["genai_server_request_duration"].record(
            server_duration, base_attributes
        )

    # Cost (OpenLIT vendor extension; not in OTel GenAI semconv)
    if "genai_cost" in metrics and cost is not None:
        metrics["genai_cost"].record(cost, base_attributes)


def set_agent_name(name: Optional[str]):
    """
    Set the current agent name in context so that downstream LLM call metrics
    are automatically tagged with gen_ai.agent.name.

    Returns a token that MUST be passed to reset_agent_name() when done,
    typically in a finally block. For simpler usage, prefer
    openlit.agent_context() which handles this automatically.
    """
    return _current_agent_name.set(name)


def reset_agent_name(token):
    """Reset the agent name context to its previous value."""
    _current_agent_name.reset(token)


def get_agent_name() -> Optional[str]:
    """Get the current agent name from context, or None."""
    return _current_agent_name.get()


def set_agent_version(version: Optional[str]):
    """Set the current agent version label in context.

    When set, provider wrappers will stamp the value on
    ``gen_ai.agent.version`` for every chat span and inference event so the
    server-side materializer can group traces by the user's preferred label
    in addition to the auto-computed ``openlit.agent.version_hash``.

    Returns a token that must be passed to :func:`reset_agent_version` when
    done (typically in a ``finally`` block).
    """
    return _current_agent_version.set(version)


def reset_agent_version(token):
    """Reset the agent version label context to its previous value."""
    _current_agent_version.reset(token)


def get_agent_version() -> Optional[str]:
    """Get the current agent version label from context, or None."""
    return _current_agent_version.get()


def set_custom_attributes(attrs: Dict[str, Any]):
    """Set custom span attributes in context. Returns a token for reset."""
    return _custom_span_attributes.set(attrs)


def reset_custom_attributes(token):
    """Reset custom span attributes context to its previous value."""
    _custom_span_attributes.reset(token)


def get_custom_attributes() -> Optional[Dict[str, Any]]:
    """Get custom span attributes from context, or None."""
    return _custom_span_attributes.get()


def _apply_custom_span_attributes(span):
    """
    Apply global and context-scoped custom attributes to a span.
    Global attributes (from init) are applied first; context attributes
    (from using_attributes / inject_additional_attributes) override on conflict.
    """
    global_attrs = OpenlitConfig.custom_span_attributes
    if global_attrs:
        for key, value in global_attrs.items():
            span.set_attribute(key, value)

    context_attrs = _custom_span_attributes.get()
    if context_attrs:
        for key, value in context_attrs.items():
            span.set_attribute(key, value)


def record_agent_duration(
    metrics, agent_name, duration, operation="chat", system=None, error_type=None
):
    """
    Record gen_ai.agent.operation.duration for an agent request.
    """
    if not metrics or "genai_agent_operation_duration" not in metrics:
        return

    attributes = {
        SemanticConvention.GEN_AI_AGENT_NAME: agent_name,
        SemanticConvention.GEN_AI_OPERATION: operation,
    }
    if system:
        attributes[SemanticConvention.GEN_AI_PROVIDER_NAME] = system
    if error_type:
        attributes[SemanticConvention.ERROR_TYPE] = error_type

    metrics["genai_agent_operation_duration"].record(duration, attributes)


def record_agent_invocation(metrics, source_agent, target_agent, system=None):
    """
    Record gen_ai.agent.invocations when one agent invokes another.
    """
    if not metrics or "genai_agent_invocations" not in metrics:
        return

    attributes = {
        SemanticConvention.GEN_AI_AGENT_SOURCE: source_agent,
        SemanticConvention.GEN_AI_AGENT_TARGET: target_agent,
    }
    if system:
        attributes[SemanticConvention.GEN_AI_PROVIDER_NAME] = system

    metrics["genai_agent_invocations"].add(1, attributes)


def record_agent_tool_error(metrics, agent_name, tool_name, system=None, model=None):
    """
    Record gen_ai.agent.tool.errors when a tool execution fails.
    """
    if not metrics or "genai_agent_tool_errors" not in metrics:
        return

    attributes = {
        SemanticConvention.GEN_AI_AGENT_NAME: agent_name,
        "gen_ai.tool.name": tool_name,
    }
    if system:
        attributes[SemanticConvention.GEN_AI_PROVIDER_NAME] = system
    if model:
        attributes[SemanticConvention.GEN_AI_REQUEST_MODEL] = model

    metrics["genai_agent_tool_errors"].add(1, attributes)


def record_embedding_metrics(
    metrics,
    gen_ai_operation,
    GEN_AI_PROVIDER_NAME,
    server_address,
    server_port,
    request_model,
    response_model,
    environment,
    application_name,
    start_time,
    end_time,
    input_tokens,
    cost,
    error_type=None,
):
    """
    Record embedding-specific metrics for the operation with proper OTel token type.

    For gen_ai.client.token.usage, only gen_ai.token.type "input" and "output" are
    used per OTel GenAI semantic conventions.

    When the operation ended in an error, pass error_type for gen_ai.client.operation.duration.
    """

    base_attributes = create_metrics_attributes(
        operation=gen_ai_operation,
        system=GEN_AI_PROVIDER_NAME,
        server_address=server_address,
        server_port=server_port,
        request_model=request_model,
        response_model=response_model,
        service_name=application_name,
        deployment_environment=environment,
        error_type=error_type,
    )

    # Record token usage with proper token type (OTel compliant)
    if input_tokens:
        input_attributes = {
            **base_attributes,
            SemanticConvention.GEN_AI_TOKEN_TYPE: SemanticConvention.GEN_AI_TOKEN_TYPE_INPUT,
        }
        metrics["genai_client_usage_tokens"].record(input_tokens, input_attributes)

    metrics["genai_client_operation_duration"].record(
        end_time - start_time, base_attributes
    )

    # Cost (OpenLIT vendor extension; not in OTel GenAI semconv)
    if "genai_cost" in metrics and cost is not None:
        metrics["genai_cost"].record(cost, base_attributes)


def record_audio_metrics(
    metrics,
    gen_ai_operation,
    GEN_AI_PROVIDER_NAME,
    server_address,
    server_port,
    request_model,
    response_model,
    environment,
    application_name,
    start_time,
    end_time,
    cost,
):
    """
    Record audio-specific metrics for the operation.
    """

    attributes = create_metrics_attributes(
        operation=gen_ai_operation,
        system=GEN_AI_PROVIDER_NAME,
        server_address=server_address,
        server_port=server_port,
        request_model=request_model,
        response_model=response_model,
        service_name=application_name,
        deployment_environment=environment,
    )
    metrics["genai_client_operation_duration"].record(end_time - start_time, attributes)
    if "genai_cost" in metrics:
        metrics["genai_cost"].record(cost, attributes)


def record_image_metrics(
    metrics,
    gen_ai_operation,
    GEN_AI_PROVIDER_NAME,
    server_address,
    server_port,
    request_model,
    response_model,
    environment,
    application_name,
    start_time,
    end_time,
    cost,
):
    """
    Record image-specific metrics for the operation.
    """

    attributes = create_metrics_attributes(
        operation=gen_ai_operation,
        system=GEN_AI_PROVIDER_NAME,
        server_address=server_address,
        server_port=server_port,
        request_model=request_model,
        response_model=response_model,
        service_name=application_name,
        deployment_environment=environment,
    )
    metrics["genai_client_operation_duration"].record(end_time - start_time, attributes)
    if "genai_cost" in metrics:
        metrics["genai_cost"].record(cost, attributes)


def common_db_span_attributes(
    scope,
    db_system,
    server_address,
    server_port,
    environment,
    application_name,
    version,
):
    """
    Set common span attributes for database operations.
    """

    scope._span.set_attribute(TELEMETRY_SDK_NAME, "openlit")
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_OPERATION,
        SemanticConvention.GEN_AI_OPERATION_TYPE_VECTORDB,
    )
    scope._span.set_attribute(SemanticConvention.DB_SYSTEM_NAME, db_system)
    scope._span.set_attribute(SemanticConvention.SERVER_ADDRESS, server_address)
    scope._span.set_attribute(SemanticConvention.SERVER_PORT, server_port)
    scope._span.set_attribute(DEPLOYMENT_ENVIRONMENT, environment)
    scope._span.set_attribute(SERVICE_NAME, application_name)
    scope._span.set_attribute(SemanticConvention.DB_SDK_VERSION, version)
    _apply_custom_span_attributes(scope._span)


def format_system_instructions(text):
    """Format system instructions per OTel GenAI content schema.

    Returns a JSON string ``[{"type": "text", "content": "..."}]`` or *None*
    when *text* is falsy.  Handles lists/tuples by joining their string elements.
    """
    if not text:
        return None
    if isinstance(text, (list, tuple)):
        text = " ".join(str(item) for item in text)
    return json.dumps([{"type": "text", "content": truncate_content(str(text))}])


def build_system_instructions_from_messages(messages):
    """
    Extract system message(s) from chat messages for ``gen_ai.system_instructions``.

    Accepts the common chat-completions schema (``[{"role": "system", "content": ...}, ...]``)
    using either dict or object access, with string or list-of-parts content.

    Returns a list of ``{"type": "text", "content": "..."}`` items per the OTel
    GenAI content schema, or ``None`` when no system message is present.
    """
    if not messages:
        return None
    instructions: List[Dict[str, str]] = []
    try:
        for msg in messages:
            role = (
                msg.get("role", "")
                if isinstance(msg, dict)
                else getattr(msg, "role", "")
            )
            if role != "system":
                continue
            content = (
                msg.get("content", "")
                if isinstance(msg, dict)
                else getattr(msg, "content", "")
            )
            if isinstance(content, list):
                for part in content:
                    if isinstance(part, dict) and part.get("type") == "text":
                        text = part.get("text", "")
                        if text:
                            instructions.append({"type": "text", "content": str(text)})
                    elif isinstance(part, str) and part:
                        instructions.append({"type": "text", "content": part})
            elif content:
                instructions.append({"type": "text", "content": str(content)})
    except Exception as e:
        logger.warning("Failed to build system instructions: %s", e, exc_info=True)
        return None
    return instructions if instructions else None


def build_tool_definitions(tools):
    """
    Extract tool/function definitions from a chat request's ``tools`` parameter.

    Supports both the OpenAI-style schema (``{"type": "function", "function": {...}}``)
    and the flat schema (``{"name": ..., "description": ..., "parameters": ...}``)
    using either dict or object access. Returns a list of
    ``{"type": "function", "name": str, "description": str, "parameters": dict}``
    items, or ``None`` when no usable tools are present.
    """
    if not tools:
        return None

    def _extract(tool):
        if isinstance(tool, dict):
            ttype = tool.get("type")
            if ttype == "function" and isinstance(tool.get("function"), dict):
                func = tool["function"]
                return {
                    "type": "function",
                    "name": func.get("name", ""),
                    "description": func.get("description", ""),
                    "parameters": func.get("parameters", {}) or {},
                }
            if "name" in tool or "parameters" in tool or "input_schema" in tool:
                return {
                    "type": "function",
                    "name": tool.get("name", ""),
                    "description": tool.get("description", ""),
                    "parameters": tool.get("parameters")
                    or tool.get("input_schema")
                    or {},
                }
            return None

        ttype = getattr(tool, "type", None)
        if ttype == "function":
            func = getattr(tool, "function", None)
            if func is not None:
                return {
                    "type": "function",
                    "name": getattr(func, "name", "")
                    or (func.get("name", "") if isinstance(func, dict) else ""),
                    "description": getattr(func, "description", "")
                    or (func.get("description", "") if isinstance(func, dict) else ""),
                    "parameters": getattr(func, "parameters", None)
                    or (func.get("parameters", {}) if isinstance(func, dict) else {})
                    or {},
                }
        if getattr(tool, "name", None) is not None:
            return {
                "type": "function",
                "name": getattr(tool, "name", "") or "",
                "description": getattr(tool, "description", "") or "",
                "parameters": getattr(tool, "parameters", None)
                or getattr(tool, "input_schema", None)
                or {},
            }
        return None

    try:
        definitions: List[Dict[str, Any]] = []
        for tool in tools:
            try:
                extracted = _extract(tool)
                if extracted and extracted.get("name"):
                    definitions.append(extracted)
            except Exception as e:
                logger.warning(
                    "Failed to process tool definition: %s", e, exc_info=True
                )
                continue
        return definitions if definitions else None
    except Exception as e:
        logger.warning("Failed to build tool definitions: %s", e, exc_info=True)
        return None


def _normalize_agent_whitespace(value: str) -> str:
    """Collapse whitespace runs; mirrors server `normalizeWhitespace`."""
    if not value:
        return ""
    return " ".join(str(value).split())


def _canonical_for_hash(value: Any) -> Any:
    """Recursively sort dict keys so JSON output is order-independent.

    Integer-valued floats become ints to match JS ``JSON.stringify``.
    """
    if isinstance(value, dict):
        return {k: _canonical_for_hash(value[k]) for k in sorted(value.keys())}
    if isinstance(value, list):
        return [_canonical_for_hash(v) for v in value]
    # JSON has one number type: the server parses ``1.0`` from the span
    # attribute and serializes it back as ``1``. Python would keep ``1.0``
    # (and ``1e+16``), so write integer-valued floats the way JS does.
    # From 1e21 up both sides already agree on exponent notation.
    if isinstance(value, float) and value.is_integer() and abs(value) < 1e21:
        return int(value)
    return value


def _round_to_3(value: Any) -> Union[int, float, None]:
    """Round to 3 decimals; integer-valued floats become ints to match JS."""
    if value is None:
        return None
    try:
        fv = float(value)
    except (TypeError, ValueError):
        return None
    if math.isnan(fv):
        return None
    rounded = round(fv * 1000) / 1000
    return int(rounded) if rounded == int(rounded) else rounded


def _coerce_max_tokens(value: Any) -> Optional[int]:
    if value is None:
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _coerce_system_prompt_for_hash(system_instructions: Any) -> str:
    """Convert system instructions to the same string the SDK emits.

    Accepts the raw attribute string (already JSON), a list of
    ``{"type": "text", "content": ...}`` parts, or a plain string.
    """
    if system_instructions is None:
        return ""
    if isinstance(system_instructions, str):
        return system_instructions
    if isinstance(system_instructions, list):
        try:
            # Use compact separators to match JavaScript's `JSON.stringify` —
            # the TS SDK's `computeAgentVersionHash` runs the list through
            # `JSON.stringify` (no whitespace), so Python must do the same or
            # the SDKs disagree on the digest for the same agent definition.
            return json.dumps(
                system_instructions,
                separators=(",", ":"),
                ensure_ascii=False,
            )
        except (TypeError, ValueError):
            return ""
    return str(system_instructions)


_VERSION_HASH_CACHE: "OrderedDict[Tuple[str, str, str, str, Tuple[str, ...]], str]" = (
    OrderedDict()
)
_VERSION_HASH_CACHE_MAX = 256


def _agent_version_cache_key(
    system_instructions: Any,
    tool_definitions: Any,
    primary_model: Optional[str],
    runtime_config: Optional[Dict[str, Any]],
    providers: Optional[List[str]],
) -> Optional[Tuple[str, str, str, str, Tuple[str, ...]]]:
    """Build a cheap, hashable key for the hot path memoization.

    Uses ``repr`` of unhashable inputs rather than full canonical
    serialization (the latter is the expensive bit we're trying to skip).
    Returns ``None`` if any input is wildly nonstandard (e.g. raises during
    ``repr``); the caller then computes the hash without caching.
    """
    try:
        si_key = (
            system_instructions
            if isinstance(system_instructions, (str, type(None)))
            else repr(system_instructions)
        )
        td_key = (
            tool_definitions
            if isinstance(tool_definitions, (str, type(None)))
            else repr(tool_definitions)
        )
        rc_key = repr(runtime_config) if runtime_config else ""
        prov_key = tuple(sorted(p for p in (providers or []) if p))
        return (si_key or "", td_key or "", primary_model or "", rc_key, prov_key)
    except Exception:
        return None


def compute_agent_version_hash(
    system_instructions: Any,
    tool_definitions: Any,
    primary_model: Optional[str],
    runtime_config: Optional[Dict[str, Any]] = None,
    providers: Optional[List[str]] = None,
) -> str:
    """Compute the canonical agent-version fingerprint.

    Mirrors ``fingerprint()`` in
    ``src/client/src/lib/platform/agents/snapshot.ts`` so that the SDK can
    stamp ``openlit.agent.version_hash`` on every span and the server-side
    materializer ends up with the same hash for the same definition.

    The fingerprint covers the bits that meaningfully change agent behavior:
    system prompt, tool set (name + schema), primary model and runtime
    config (temperature / top_p / max_tokens / provider).

    **Memoization**: chat-span finalizers call this on every LLM request and
    the inputs are typically stable references for a given agent. A small
    process-local LRU avoids re-running canonical serialization +
    SHA1 on every hot-path call. The cache is bounded at
    ``_VERSION_HASH_CACHE_MAX`` so it can't grow unbounded in tools that
    rotate through many agent definitions (load-test rigs, multiagent
    systems with per-request configs, etc.).
    """
    cache_key = _agent_version_cache_key(
        system_instructions, tool_definitions, primary_model, runtime_config, providers
    )
    if cache_key is not None:
        cached = _VERSION_HASH_CACHE.get(cache_key)
        if cached is not None:
            # Move-to-end for LRU recency; race-tolerant under the GIL.
            try:
                _VERSION_HASH_CACHE.move_to_end(cache_key)
            except Exception:
                pass
            return cached

    rc = runtime_config or {}
    providers_sorted = sorted(p for p in (providers or []) if p)

    tools: List[Dict[str, Any]] = []
    if tool_definitions:
        for tool in tool_definitions:
            if not isinstance(tool, dict):
                continue
            name = tool.get("name") or ""
            if not name:
                continue
            schema = tool.get("parameters")
            if schema is None:
                schema = tool.get("input_schema")
            if schema is None:
                schema = tool.get("schema")
            tools.append({"n": name, "s": _canonical_for_hash(schema)})
        tools.sort(key=lambda t: t["n"])

    payload = _canonical_for_hash(
        {
            "sp": _normalize_agent_whitespace(
                _coerce_system_prompt_for_hash(system_instructions)
            ),
            "tools": tools,
            "model": primary_model or "",
            "cfg": {
                "temperature": _round_to_3(rc.get("temperature")),
                "top_p": _round_to_3(rc.get("top_p")),
                "max_tokens": _coerce_max_tokens(rc.get("max_tokens")),
                "provider": rc.get("provider")
                or (providers_sorted[0] if providers_sorted else ""),
            },
        }
    )

    encoded = json.dumps(
        payload, separators=(",", ":"), ensure_ascii=False, sort_keys=True
    )
    result = hashlib.sha1(encoded.encode("utf-8")).hexdigest()[:16]

    if cache_key is not None:
        _VERSION_HASH_CACHE[cache_key] = result
        if len(_VERSION_HASH_CACHE) > _VERSION_HASH_CACHE_MAX:
            try:
                _VERSION_HASH_CACHE.popitem(last=False)
            except Exception:
                pass
    return result


def apply_agent_version_attributes(
    span,
    *,
    system_instructions: Any = None,
    tool_definitions: Any = None,
    primary_model: Optional[str] = None,
    runtime_config: Optional[Dict[str, Any]] = None,
    providers: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """Stamp ``openlit.agent.version_hash`` (auto) and ``gen_ai.agent.version``
    (user-supplied, if any) on the span; return the same attributes as a dict
    so the caller can merge them into the inference event extras.

    The hash is computed from the canonical fingerprint (system prompt + tool
    set + primary model + sampling config) so the SDK and the server-side
    materializer agree on a single value per agent definition.
    """
    out: Dict[str, Any] = {}
    try:
        version_hash = compute_agent_version_hash(
            system_instructions=system_instructions,
            tool_definitions=tool_definitions,
            primary_model=primary_model,
            runtime_config=runtime_config,
            providers=providers,
        )
        if version_hash:
            out[SemanticConvention.OPENLIT_AGENT_VERSION_HASH] = version_hash
            if span is not None:
                try:
                    span.set_attribute(
                        SemanticConvention.OPENLIT_AGENT_VERSION_HASH,
                        version_hash,
                    )
                except Exception as e:
                    logger.debug(
                        "Failed to set openlit.agent.version_hash on span: %s",
                        e,
                    )
    except Exception as e:
        logger.debug("Failed to compute agent version hash: %s", e)

    try:
        version_label = _current_agent_version.get()
    except LookupError:
        version_label = None
    if version_label:
        out[SemanticConvention.GEN_AI_AGENT_VERSION] = version_label
        if span is not None:
            try:
                span.set_attribute(
                    SemanticConvention.GEN_AI_AGENT_VERSION, version_label
                )
            except Exception as e:
                logger.debug("Failed to set gen_ai.agent.version on span: %s", e)
    return out


def format_input_message(role, content):
    """Return a single message dict following the OTel GenAI parts schema."""
    return {
        "role": role,
        "parts": [{"type": "text", "content": truncate_content(str(content))}],
    }


def format_output_message(content, finish_reason=None):
    """Return an assistant message dict following the OTel GenAI parts schema."""
    msg = {
        "role": "assistant",
        "parts": [{"type": "text", "content": truncate_content(str(content))}],
    }
    if finish_reason:
        msg["finish_reason"] = finish_reason
    return msg


def common_framework_span_attributes(
    scope,
    framework_system,
    server_address,
    server_port,
    environment,
    application_name,
    version,
    endpoint,
    instance=None,
):
    """
    Set common span attributes for GenAI framework operations.
    """

    scope._span.set_attribute(TELEMETRY_SDK_NAME, "openlit")
    scope._span.set_attribute(SemanticConvention.GEN_AI_SDK_VERSION, version)
    scope._span.set_attribute(SemanticConvention.GEN_AI_PROVIDER_NAME, framework_system)
    scope._span.set_attribute(SemanticConvention.GEN_AI_OPERATION, endpoint)
    model_name = getattr(instance, "model_name", None) if instance else None
    if model_name:
        scope._span.set_attribute(SemanticConvention.GEN_AI_REQUEST_MODEL, model_name)
    if server_address:
        scope._span.set_attribute(SemanticConvention.SERVER_ADDRESS, server_address)
        if server_port:
            scope._span.set_attribute(SemanticConvention.SERVER_PORT, server_port)
    scope._span.set_attribute(DEPLOYMENT_ENVIRONMENT, environment)
    scope._span.set_attribute(SERVICE_NAME, application_name)
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_CLIENT_OPERATION_DURATION,
        scope._end_time - scope._start_time,
    )
    _apply_custom_span_attributes(scope._span)


def record_mcp_metrics(
    metrics,
    mcp_operation,
    mcp_method,
    mcp_transport_type,
    mcp_tool_name,
    mcp_resource_uri,
    mcp_resource_name,
    mcp_prompt_name,
    environment,
    application_name,
    start_time,
    end_time,
    request_size=None,
    response_size=None,
    is_error=False,
):
    """
    Records MCP-specific metrics for business intelligence and operational insights.

    Args:
        metrics: Dictionary of meter instruments
        mcp_operation: The MCP operation type (tools/list, tools/call, etc.)
        mcp_method: The specific MCP method name
        mcp_transport_type: Transport type (stdio, sse, websocket)
        mcp_tool_name: Tool name for tool operations
        mcp_resource_uri: Resource URI for resource operations
        mcp_resource_name: Resource name for resource operations
        mcp_prompt_name: Prompt name for prompt operations
        environment: Deployment environment
        application_name: Application name
        start_time: Operation start time
        end_time: Operation end time
        request_size: Request payload size in bytes
        response_size: Response payload size in bytes
        is_error: Whether the operation resulted in an error
    """
    if not metrics:
        return

    try:
        # Calculate operation duration
        duration = end_time - start_time

        # Enhanced attributes for all MCP metrics with full business intelligence
        enhanced_attributes = {
            TELEMETRY_SDK_NAME: "openlit",
            SERVICE_NAME: application_name,  # Server application name
            DEPLOYMENT_ENVIRONMENT: environment,
            SemanticConvention.MCP_OPERATION: mcp_operation,
            SemanticConvention.MCP_METHOD: mcp_method,
            SemanticConvention.MCP_SYSTEM: "mcp",
        }

        # Add transport type if available
        if mcp_transport_type:
            enhanced_attributes[SemanticConvention.MCP_TRANSPORT_TYPE] = str(
                mcp_transport_type
            )

        # Add tool name to ALL metrics for complete business intelligence
        if mcp_tool_name:
            enhanced_attributes[SemanticConvention.MCP_TOOL_NAME] = str(mcp_tool_name)

        # Add resource URI and name to ALL metrics when available
        if mcp_resource_uri:
            enhanced_attributes[SemanticConvention.MCP_RESOURCE_URI] = str(
                mcp_resource_uri
            )
        if mcp_resource_name:
            enhanced_attributes[SemanticConvention.MCP_RESOURCE_NAME] = str(
                mcp_resource_name
            )

        # Add prompt name to ALL metrics when available
        if mcp_prompt_name:
            enhanced_attributes[SemanticConvention.MCP_PROMPT_NAME] = str(
                mcp_prompt_name
            )

        # Add client identification when possible
        # Note: In MCP, the "server" generates metrics but serves "clients"
        # We can try to identify the client from transport or add explicit client tracking
        if mcp_transport_type == "stdio":
            # For stdio transport, client spawns server as subprocess
            enhanced_attributes[SemanticConvention.MCP_CLIENT_TYPE] = "external_spawn"
        elif mcp_transport_type in ["websocket", "sse"]:
            # For network transports, client connects to running server
            enhanced_attributes[SemanticConvention.MCP_CLIENT_TYPE] = "network_client"

        # Record general MCP request count (now with tool name when available)
        if "mcp_requests" in metrics:
            metrics["mcp_requests"].add(1, enhanced_attributes)

        # Record operation duration (now with tool name for tool-specific performance analysis)
        if "mcp_client_operation_duration" in metrics:
            metrics["mcp_client_operation_duration"].record(
                duration, enhanced_attributes
            )

        # Record request size (now with tool name for payload analysis by tool)
        if request_size and "mcp_request_size" in metrics:
            metrics["mcp_request_size"].record(request_size, enhanced_attributes)

        # Record response size (now with tool name for response size analysis by tool)
        if response_size and "mcp_response_size" in metrics:
            metrics["mcp_response_size"].record(response_size, enhanced_attributes)

        # Record transport usage (now with enhanced context)
        if "mcp_transport_usage" in metrics and mcp_transport_type:
            metrics["mcp_transport_usage"].add(1, enhanced_attributes)

        # Record tool-specific metrics (tool name already in enhanced_attributes)
        if mcp_tool_name and "mcp_tool_calls" in metrics:
            metrics["mcp_tool_calls"].add(1, enhanced_attributes)

        # Record resource-specific metrics (resource URI already in enhanced_attributes)
        if mcp_resource_uri and "mcp_resource_reads" in metrics:
            metrics["mcp_resource_reads"].add(1, enhanced_attributes)

        # Record prompt-specific metrics (prompt name already in enhanced_attributes)
        if mcp_prompt_name and "mcp_prompt_gets" in metrics:
            metrics["mcp_prompt_gets"].add(1, enhanced_attributes)

        # Record error metrics for ALL operations (1 for error, 0 for success)
        if "mcp_errors" in metrics:
            error_count = 1 if is_error else 0
            error_attributes = {
                **enhanced_attributes,
                "mcp.error": is_error,
            }
            metrics["mcp_errors"].add(error_count, error_attributes)

        # Record success rate (now with tool name for tool-specific success rate analysis)
        if "mcp_operation_success_rate" in metrics:
            success_rate = 0.0 if is_error else 1.0
            metrics["mcp_operation_success_rate"].record(
                success_rate, enhanced_attributes
            )

    except Exception:
        # Silently ignore metrics recording errors
        pass


def record_framework_metrics(
    metrics,
    gen_ai_operation,
    GEN_AI_PROVIDER_NAME,
    server_address,
    server_port,
    environment,
    application_name,
    start_time,
    end_time,
):
    """
    Record basic framework metrics for the operation (only gen_ai_requests counter).
    """

    attributes = create_metrics_attributes(
        operation=gen_ai_operation,
        system=GEN_AI_PROVIDER_NAME,
        server_address=server_address,
        server_port=server_port,
        request_model="unknown",
        response_model="unknown",
        service_name=application_name,
        deployment_environment=environment,
    )
    metrics["genai_client_operation_duration"].record(end_time - start_time, attributes)


def record_db_metrics(
    metrics,
    db_system,
    server_address,
    server_port,
    environment,
    application_name,
    start_time,
    end_time,
    db_operation,
):
    """
    Record database-specific metrics for the operation.
    """

    attributes = create_db_metrics_attributes(
        service_name=application_name,
        deployment_environment=environment,
        db_system=db_system,
        db_operation=db_operation,
        server_address=server_address,
        server_port=server_port,
    )
    metrics["db_requests"].add(1, attributes)
    metrics["db_client_operation_duration"].record(end_time - start_time, attributes)
