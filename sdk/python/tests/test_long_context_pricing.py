# pylint: disable=missing-function-docstring, missing-class-docstring, too-few-public-methods
"""Regression tests for long-context tier pricing in ``get_chat_model_cost``."""

import json
from pathlib import Path

import pytest

from openlit.__helpers import get_chat_model_cost


BASE_RATES = {
    "promptPrice": 0.002,
    "completionPrice": 0.012,
    "cacheReadPrice": 0.0002,
    "cacheCreationPrice": 0.002,
}

PRICING = {
    "chat": {
        "long-context-model": {
            **BASE_RATES,
            "longContext": {
                "threshold": 200000,
                "promptPrice": 0.004,
                "completionPrice": 0.018,
                "cacheReadPrice": 0.0004,
                "cacheCreationPrice": 0.004,
            },
        },
        "base-only-model": {**BASE_RATES},
    }
}


def _approx(value):
    return pytest.approx(value, rel=1e-9)


def _bundled_pricing():
    path = Path(__file__).resolve().parents[3] / "assets" / "pricing.json"
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


class TestLongContextThreshold:
    def test_gemini_over_threshold_uses_long_context_rates(self):
        cost = get_chat_model_cost(
            "gemini-3.1-pro-preview", _bundled_pricing(), 250_000, 1_000
        )
        expected = (250_000 / 1000) * 0.004 + (1_000 / 1000) * 0.018
        assert cost == _approx(expected)

    def test_at_threshold_stays_on_base_rates(self):
        cost = get_chat_model_cost(
            "gemini-3.1-pro-preview", _bundled_pricing(), 200_000, 1_000
        )
        expected = (200_000 / 1000) * 0.002 + (1_000 / 1000) * 0.012
        assert cost == _approx(expected)

    def test_one_token_over_threshold_switches_tier(self):
        cost = get_chat_model_cost(
            "gemini-3.1-pro-preview", _bundled_pricing(), 200_001, 1_000
        )
        expected = (200_001 / 1000) * 0.004 + (1_000 / 1000) * 0.018
        assert cost == _approx(expected)

    def test_model_without_long_context_uses_base_rates(self):
        cost = get_chat_model_cost("base-only-model", PRICING, 250_000, 1_000)
        expected = (250_000 / 1000) * 0.002 + (1_000 / 1000) * 0.012
        assert cost == _approx(expected)


class TestLongContextCacheAccounting:
    def test_haiku_exclusive_cache_tokens_cross_threshold(self):
        cost = get_chat_model_cost(
            "claude-haiku-5-5",
            _bundled_pricing(),
            prompt_tokens=50_000,
            completion_tokens=1_000,
            cache_read_tokens=60_000,
        )
        expected = (
            (50_000 / 1000) * 0.0005
            + (60_000 / 1000) * 0.00005
            + (1_000 / 1000) * 0.0025
        )
        assert cost == _approx(expected)

    def test_haiku_inclusive_cache_tokens_cross_threshold(self):
        cost = get_chat_model_cost(
            "claude-haiku-5-5",
            _bundled_pricing(),
            prompt_tokens=110_000,
            completion_tokens=1_000,
            cache_read_tokens=60_000,
            prompt_tokens_include_cache=True,
        )
        expected = (
            (50_000 / 1000) * 0.0005
            + (60_000 / 1000) * 0.00005
            + (1_000 / 1000) * 0.0025
        )
        assert cost == _approx(expected)

    def test_inclusive_prompt_does_not_double_count_cache_for_threshold(self):
        # 100k inclusive total is exactly at the threshold and must use base
        # rates; adding cache tokens on top would wrongly move it to 160k.
        cost = get_chat_model_cost(
            "claude-haiku-5-5",
            _bundled_pricing(),
            prompt_tokens=100_000,
            completion_tokens=0,
            cache_read_tokens=60_000,
            prompt_tokens_include_cache=True,
        )
        expected = (
            (40_000 / 1000) * 0.0001 + (60_000 / 1000) * 0.00001
        )
        assert cost == _approx(expected)

    def test_exclusive_cache_tokens_cross_threshold(self):
        below = get_chat_model_cost(
            "claude-haiku-5-5",
            _bundled_pricing(),
            prompt_tokens=40_000,
            completion_tokens=0,
            cache_read_tokens=60_000,
        )
        above = get_chat_model_cost(
            "claude-haiku-5-5",
            _bundled_pricing(),
            prompt_tokens=40_001,
            completion_tokens=0,
            cache_read_tokens=60_000,
        )
        assert below == _approx(
            (40_000 / 1000) * 0.0001 + (60_000 / 1000) * 0.00001
        )
        assert above == _approx(
            (40_001 / 1000) * 0.0005 + (60_000 / 1000) * 0.00005
        )

    def test_cache_creation_tokens_cross_threshold(self):
        cost = get_chat_model_cost(
            "claude-haiku-5-5",
            _bundled_pricing(),
            prompt_tokens=50_000,
            completion_tokens=1_000,
            cache_creation_tokens=60_000,
        )
        expected = (
            (50_000 / 1000) * 0.0005
            + (60_000 / 1000) * 0.000625
            + (1_000 / 1000) * 0.0025
        )
        assert cost == _approx(expected)


class TestMalformedLongContextMetadata:
    @pytest.mark.parametrize(
        "long_context",
        [
            pytest.param("not-a-dict", id="non-dict"),
            pytest.param(None, id="none"),
            pytest.param({}, id="missing-threshold"),
            pytest.param(
                {"threshold": None, "promptPrice": 0.004, "completionPrice": 0.018},
                id="none-threshold",
            ),
            pytest.param(
                {
                    "threshold": "200000",
                    "promptPrice": 0.004,
                    "completionPrice": 0.018,
                },
                id="string-threshold",
            ),
            pytest.param(
                {
                    "threshold": True,
                    "promptPrice": 0.004,
                    "completionPrice": 0.018,
                },
                id="boolean-threshold",
            ),
            pytest.param(
                {
                    "threshold": 200000,
                    "promptPrice": "0.004",
                    "completionPrice": 0.018,
                },
                id="string-prompt-price",
            ),
            pytest.param(
                {
                    "threshold": 200000,
                    "promptPrice": 0.004,
                    "completionPrice": True,
                },
                id="boolean-completion-price",
            ),
            pytest.param(
                {
                    "threshold": 200000,
                    "promptPrice": 0.004,
                    "completionPrice": 0.018,
                    "cacheReadPrice": None,
                },
                id="none-cache-read-price",
            ),
            pytest.param(
                {
                    "threshold": 200000,
                    "promptPrice": 0.004,
                    "completionPrice": 0.018,
                    "cacheCreationPrice": "0.004",
                },
                id="string-cache-creation-price",
            ),
            pytest.param(
                {
                    "threshold": 200000,
                    "promptPrice": -0.004,
                    "completionPrice": 0.018,
                },
                id="negative-prompt-price",
            ),
            pytest.param(
                {
                    "threshold": 200000,
                    "promptPrice": 0.004,
                    "completionPrice": -0.018,
                },
                id="negative-completion-price",
            ),
            pytest.param(
                {
                    "threshold": 200000,
                    "promptPrice": 0.004,
                    "completionPrice": 0.018,
                    "cacheReadPrice": -0.0004,
                },
                id="negative-cache-read-price",
            ),
            pytest.param(
                {
                    "threshold": 200000,
                    "promptPrice": 0.004,
                    "completionPrice": 0.018,
                    "cacheCreationPrice": -0.004,
                },
                id="negative-cache-creation-price",
            ),
            pytest.param(
                {
                    "threshold": 10**400,
                    "promptPrice": 0.004,
                    "completionPrice": 0.018,
                },
                id="oversized-int-threshold",
            ),
            pytest.param(
                {
                    "threshold": 200000,
                    "promptPrice": 10**400,
                    "completionPrice": 0.018,
                },
                id="oversized-int-prompt-price",
            ),
            pytest.param(
                {
                    "threshold": 200000,
                    "promptPrice": 0.004,
                    "completionPrice": 10**400,
                },
                id="oversized-int-completion-price",
            ),
            pytest.param(
                {
                    "threshold": 200000,
                    "promptPrice": 0.004,
                    "completionPrice": 0.018,
                    "cacheReadPrice": 10**400,
                },
                id="oversized-int-cache-read-price",
            ),
            pytest.param(
                {
                    "threshold": 200000,
                    "promptPrice": 0.004,
                    "completionPrice": 0.018,
                    "cacheCreationPrice": 10**400,
                },
                id="oversized-int-cache-creation-price",
            ),
        ],
    )
    def test_malformed_metadata_falls_back_to_base_rates(self, long_context):
        pricing = {
            "chat": {
                "model-with-malformed-long-context": {
                    **BASE_RATES,
                    "longContext": long_context,
                }
            }
        }
        cost = get_chat_model_cost(
            "model-with-malformed-long-context", pricing, 250_000, 1_000
        )
        expected = (250_000 / 1000) * 0.002 + (1_000 / 1000) * 0.012
        assert cost == _approx(expected)
