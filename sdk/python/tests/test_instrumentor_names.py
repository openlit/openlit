# pylint: disable=missing-function-docstring, missing-class-docstring
"""
Unit tests for instrumentor name resolution.

``disabled_instrumentors`` is matched against the canonical keys of
``MODULE_NAME_MAP``, and those keys are not consistent about hyphens versus
underscores (``llama_index`` and ``pydantic_ai`` next to ``openai-agents`` and
``google-ai-studio``). A name that does not resolve is dropped with a warning
and the instrumentation stays enabled, so every spelling a user can reasonably
reach for has to normalize onto its canonical key.
"""

from unittest.mock import Mock

import pytest

from openlit import apply_controller_mode_defaults, instrument_if_available
from openlit._instrumentors import (
    INSTRUMENTOR_ALIASES,
    INSTRUMENTOR_MAP,
    MODULE_NAME_MAP,
    normalize_instrumentor_name,
    normalize_instrumentor_names,
)


def test_both_separator_spellings_resolve():
    """Every canonical key is reachable with hyphens or with underscores."""
    unreachable = []
    for key in MODULE_NAME_MAP:
        for spelling in (key.replace("-", "_"), key.replace("_", "-")):
            if normalize_instrumentor_name(spelling) not in MODULE_NAME_MAP:
                unreachable.append(spelling)
    assert not unreachable, f"unreachable spellings: {unreachable}"


def test_aliases_point_at_canonical_keys():
    """No alias may resolve to a name that is not itself an instrumentor."""
    dangling = [
        (alias, target)
        for alias, target in INSTRUMENTOR_ALIASES.items()
        if target not in MODULE_NAME_MAP
    ]
    assert not dangling, f"aliases pointing nowhere: {dangling}"


def test_aliases_do_not_shadow_canonical_keys():
    shadowing = [alias for alias in INSTRUMENTOR_ALIASES if alias in MODULE_NAME_MAP]
    assert not shadowing, f"aliases shadowing canonical keys: {shadowing}"


def test_the_two_registries_agree():
    assert sorted(MODULE_NAME_MAP) == sorted(INSTRUMENTOR_MAP)


def test_distribution_names_resolve():
    """The names the instrumentations declare in ``_instruments`` resolve."""
    assert normalize_instrumentor_name("llama-index") == "llama_index"
    assert normalize_instrumentor_name("pydantic-ai") == "pydantic_ai"
    assert normalize_instrumentor_name("reka-api") == "reka-api"
    assert normalize_instrumentor_name("jev") == "typesafe"
    assert normalize_instrumentor_name("typesafe-ai") == "typesafe"
    assert normalize_instrumentor_name("typesafe_sdk") == "typesafe"
    assert normalize_instrumentor_name("typesafe-sdk") == "typesafe"
    assert MODULE_NAME_MAP["typesafe"] == "typesafe_sdk"


def test_module_directory_names_resolve():
    """``openlit/instrumentation/llamaindex`` is also spelled without a separator."""
    assert normalize_instrumentor_name("llamaindex") == "llama_index"


def test_normalization_is_case_insensitive():
    assert normalize_instrumentor_names(["LlamaIndex", "Pydantic-AI", "AIOHTTP"]) == [
        "llama_index",
        "pydantic_ai",
        "aiohttp-client",
    ]


def test_unknown_names_pass_through_unchanged():
    assert normalize_instrumentor_name("not-an-instrumentor") == "not-an-instrumentor"
    assert not normalize_instrumentor_names([])
    assert not normalize_instrumentor_names(None)


@pytest.mark.parametrize(
    ("disabled", "controller_mode", "enabled"),
    [
        ([], None, True),
        (["httpx2"], None, False),
        (["httpx"], None, False),
        (["http"], None, False),
        ([], "agent_observability", False),
    ],
)
def test_httpx2_transport_respects_http_settings(
    monkeypatch, disabled, controller_mode, enabled
):
    """The official HTTPX2 transport follows HTTP tracing and controller settings."""
    monkeypatch.setattr("openlit.module_exists", lambda module: module == "httpx2")
    instrumentor = Mock()
    instrument_if_available(
        "httpx2",
        instrumentor,
        None,
        apply_controller_mode_defaults(controller_mode, disabled),
    )
    if enabled:
        instrumentor.instrument.assert_called_once_with()
    else:
        instrumentor.instrument.assert_not_called()
