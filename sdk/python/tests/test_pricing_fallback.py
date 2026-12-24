# pylint: disable=missing-function-docstring, missing-class-docstring, too-few-public-methods
"""
Unit tests for the offline pricing fallback in ``get_chat_model_cost``.

``fetch_pricing_info`` returns ``{}`` when the pricing file cannot be
downloaded (air-gapped hosts, proxies, GitHub outages), and models that the
pricing file does not list (dated snapshot ids, new releases) used to cost 0.
Both cases are priced from the optional ``llm-prices`` table (the ``pricing``
extra), while entries in ``pricing_info`` keep taking precedence.
"""

import asyncio
import importlib
import threading
import json
import os
from concurrent.futures import ThreadPoolExecutor

import pytest

from openlit.__helpers import get_chat_model_cost

llm_prices = pytest.importorskip("llm_prices")


PRICING_JSON = os.path.join(
    os.path.dirname(__file__), "..", "..", "..", "assets", "pricing.json"
)

# Anthropic's pinned snapshot id: $3 / $15 per 1M tokens, cache read $0.30,
# 5-minute cache write $3.75.
SONNET_4_5 = "claude-sonnet-4-5-20250929"


def _approx(value):
    return pytest.approx(value, rel=1e-9)


def _shipped_pricing():
    with open(PRICING_JSON, encoding="utf-8") as f:
        return json.load(f)


def _expected(model, prompt_tokens, completion_tokens):
    price = llm_prices.lookup(model)
    return (prompt_tokens * price.input + completion_tokens * price.output) / 1e6


class TestPricingFileUnavailable:
    """``fetch_pricing_info`` failed and returned ``{}``."""

    @pytest.mark.parametrize("pricing_info", [{}, None, {"chat": {}}])
    def test_known_model_is_priced(self, pricing_info):
        cost = get_chat_model_cost(SONNET_4_5, pricing_info, 1000, 500)
        assert cost == _approx(1000 / 1e6 * 3.0 + 500 / 1e6 * 15.0)

    def test_cache_tokens_added_on_top(self):
        # Anthropic convention: prompt_tokens excludes cache tokens.
        cost = get_chat_model_cost(
            SONNET_4_5,
            {},
            800,
            500,
            cache_read_tokens=100,
            cache_creation_tokens=100,
        )
        expected = (800 * 3.0 + 500 * 15.0 + 100 * 0.3 + 100 * 3.75) / 1e6
        assert cost == _approx(expected)

    def test_inclusive_prompt_tokens_not_billed_twice(self):
        # LangChain convention: prompt_tokens already includes cache tokens.
        cost = get_chat_model_cost(
            SONNET_4_5,
            {},
            1000,
            500,
            cache_read_tokens=100,
            cache_creation_tokens=100,
            prompt_tokens_include_cache=True,
        )
        expected = (800 * 3.0 + 500 * 15.0 + 100 * 0.3 + 100 * 3.75) / 1e6
        assert cost == _approx(expected)

    def test_provider_prefixed_and_bedrock_ids(self):
        for model, input_rate, output_rate in (
            ("anthropic/claude-sonnet-4-5-20250929", 3.0, 15.0),
            ("us.anthropic.claude-sonnet-4-5-20250929-v1:0", 3.3, 16.5),
        ):
            expected = (1000 * input_rate + 500 * output_rate) / 1e6
            assert get_chat_model_cost(model, {}, 1000, 500) == _approx(expected)


class TestModelsMissingFromPricingFile:
    """Models absent from the shipped ``assets/pricing.json`` no longer cost 0."""

    @pytest.mark.parametrize(
        "model",
        [
            SONNET_4_5,
            "claude-sonnet-4-20250514",
            "claude-sonnet-5",
            "o1",
            "o3-pro",
            "gpt-6-sol",
            "gemini-3.8-flash",
            "grok-4.7",
            "deepseek-v4-pro",
        ],
    )
    def test_priced_with_shipped_pricing_file(self, model):
        cost = get_chat_model_cost(model, _shipped_pricing(), 1000, 500)
        assert cost > 0
        if model not in _shipped_pricing()["chat"]:
            assert cost == _approx(_expected(model, 1000, 500))


class TestPricingInfoTakesPrecedence:
    def test_custom_entry_wins_over_fallback(self):
        pricing = {
            "chat": {SONNET_4_5: {"promptPrice": 0.001, "completionPrice": 0.002}}
        }
        cost = get_chat_model_cost(SONNET_4_5, pricing, 1000, 500)
        assert cost == _approx(0.001 + 0.001)

    def test_shipped_entry_unchanged(self):
        pricing = _shipped_pricing()
        entry = pricing["chat"]["gpt-4o"]
        cost = get_chat_model_cost("gpt-4o", pricing, 1000, 500)
        assert cost == _approx(entry["promptPrice"] + 0.5 * entry["completionPrice"])

    def test_live_opt_in_prices_only_missing_entries(self, monkeypatch):
        helpers = importlib.import_module("openlit.__helpers")

        class Source:
            def price(self, model):
                assert model == "new-billed-model"
                return llm_prices.Price(provider="openai", model=model, input=2, output=4)

        monkeypatch.setenv("OPENLIT_LLM_PRICES_KEY", "lpp_live_mock")
        monkeypatch.setattr(helpers, "_live_price_source", lambda key: Source())
        assert get_chat_model_cost("new-billed-model", {}, 1000, 100) == _approx(0.0024)
        custom = {"chat": {SONNET_4_5: {"promptPrice": 1, "completionPrice": 2}}}
        assert get_chat_model_cost(SONNET_4_5, custom, 1000, 1000) == 3

    def test_live_fallback_is_disabled_without_explicit_key(self, monkeypatch):
        helpers = importlib.import_module("openlit.__helpers")

        monkeypatch.delenv("OPENLIT_LLM_PRICES_KEY", raising=False)
        monkeypatch.setattr(
            helpers, "_live_price_source", lambda _: pytest.fail("unexpected live lookup")
        )
        assert get_chat_model_cost(SONNET_4_5, {}, 1000, 500) > 0

    def test_concurrent_live_lookups_share_one_catalog_refresh(self, monkeypatch):
        helpers = importlib.import_module("openlit.__helpers")
        from llm_prices.pro import Pro

        started, release = threading.Event(), threading.Event()
        ready = threading.Barrier(2)
        refreshes = []
        models = ("new-concurrent-model-a", "new-concurrent-model-b")

        def fetch_catalog(_):
            refreshes.append(1)
            started.set()
            assert release.wait(timeout=3)
            return {
                ("openai", model): llm_prices.Price(
                    provider="openai", model=model, input=2, output=4
                )
                for model in models
            }, "test-snapshot"

        def lookup(model):
            ready.wait(timeout=3)
            return helpers._read_live_chat_price("concurrent-catalog-test", model)

        monkeypatch.setattr(Pro, "live_catalog", fetch_catalog)
        helpers._live_price_source.cache_clear()
        try:
            with ThreadPoolExecutor(max_workers=2) as executor:
                futures = [executor.submit(lookup, model) for model in models]
                try:
                    assert started.wait(timeout=3)
                finally:
                    release.set()
                for future in futures:
                    assert future.result(timeout=3) == {
                        "promptPrice": 0.002,
                        "completionPrice": 0.004,
                    }
            assert len(refreshes) == 1
        finally:
            helpers._live_price_source.cache_clear()


    def test_live_source_setup_failure_keeps_bundled_rate(self, monkeypatch):
        helpers = importlib.import_module("openlit.__helpers")
        monkeypatch.setenv("OPENLIT_LLM_PRICES_KEY", "setup-failure-test")

        def unavailable(_):
            raise RuntimeError("catalog unavailable")

        monkeypatch.setattr(helpers, "_live_price_source", unavailable)
        assert get_chat_model_cost(SONNET_4_5, {}, 1000, 500) == _approx(0.0105)

    def test_async_live_lookup_returns_without_blocking_and_reuses_result(self, monkeypatch):
        helpers = importlib.import_module("openlit.__helpers")
        monkeypatch.setenv("OPENLIT_LLM_PRICES_KEY", "async-lookup-test")
        started, release = threading.Event(), threading.Event()

        class Source:
            def price(self, model):
                started.set()
                assert release.wait(timeout=3)
                return llm_prices.Price(provider="openai", model=model, input=2, output=4)

        monkeypatch.setattr(helpers, "_live_price_source", lambda _: Source())

        async def exercise():
            assert get_chat_model_cost("new-async-model", {}, 1000, 100) == 0
            assert await asyncio.to_thread(started.wait, 1)
            release.set()
            for _ in range(100):
                result = get_chat_model_cost("new-async-model", {}, 1000, 100)
                if result:
                    assert result == _approx(0.0024)
                    return
                await asyncio.sleep(0.01)
            pytest.fail("live background lookup did not complete")

        try:
            asyncio.run(exercise())
        finally:
            release.set()


class TestStillZero:
    @pytest.mark.parametrize(
        "model",
        [
            "does-not-exist",
            "llama3",
            "gpt-oss:20b",
            # Listed by llm-prices only as a Groq row; a self-hosted vLLM
            # deployment uses the same id and must not be billed Groq's rate.
            "openai/gpt-oss-120b",
        ],
    )
    def test_unknown_or_self_hosted_model_costs_zero(self, model):
        assert get_chat_model_cost(model, {}, 1000, 500) == 0
