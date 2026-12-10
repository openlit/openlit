# pylint: disable=protected-access, missing-function-docstring, missing-class-docstring, too-few-public-methods, attribute-defined-outside-init
"""Regression tests: Anthropic 1-hour prompt-cache writes are priced at the 1-hour rate.

Anthropic bills a cache write by its TTL: 1.25x the input price for 5 minutes
and 2x for 1 hour. The Messages API reports the split in
``usage.cache_creation.ephemeral_5m_input_tokens`` /
``ephemeral_1h_input_tokens`` next to the ``cache_creation_input_tokens``
total. The instrumentation read only the total and ``pricing.json`` had a
single ``cacheCreationPrice``, so every 1-hour write was billed at the
5-minute rate (#2222).
"""

import json
import os

import pytest

from openlit.__helpers import get_chat_model_cost
from openlit._config import OpenlitConfig
from openlit.instrumentation.anthropic.utils import common_chat_logic, process_chunk
from openlit.semcov import SemanticConvention


def _bundled_pricing():
    path = os.path.join(
        os.path.dirname(__file__), "..", "..", "..", "assets", "pricing.json"
    )
    if not os.path.exists(path):
        pytest.skip("bundled pricing.json not available in this checkout")
    with open(path, "r", encoding="utf-8") as handle:
        return json.load(handle)


def _approx(value):
    return pytest.approx(value, rel=1e-9)


MODEL = "claude-sonnet-5-5"
# Per 1M tokens: input $2, output $10, 5-minute write $2.50, 1-hour write $4.
PER_M = 1_000_000


class TestCost:
    def test_one_hour_write_billed_at_one_hour_rate(self):
        # The example from #2222: 200 input, 9,000 written to the 1-hour cache, 300 output.
        cost = get_chat_model_cost(
            MODEL,
            _bundled_pricing(),
            200,
            300,
            cache_creation_tokens=9000,
            cache_creation_1h_tokens=9000,
        )
        assert cost == _approx((200 * 2 + 9000 * 4 + 300 * 10) / PER_M)  # $0.0394

    def test_five_minute_write_unchanged(self):
        cost = get_chat_model_cost(
            MODEL, _bundled_pricing(), 200, 300, cache_creation_tokens=9000
        )
        assert cost == _approx((200 * 2 + 9000 * 2.5 + 300 * 10) / PER_M)  # $0.0259

    def test_mixed_write_splits_the_total(self):
        cost = get_chat_model_cost(
            MODEL,
            _bundled_pricing(),
            0,
            0,
            cache_creation_tokens=1000,
            cache_creation_1h_tokens=400,
        )
        assert cost == _approx((600 * 2.5 + 400 * 4) / PER_M)

    def test_model_without_one_hour_price_falls_back_to_cache_creation_price(self):
        pricing = {
            "chat": {
                "m": {
                    "promptPrice": 0.002,
                    "completionPrice": 0.01,
                    "cacheCreationPrice": 0.0025,
                }
            }
        }
        cost = get_chat_model_cost(
            "m", pricing, 0, 0, cache_creation_tokens=1000, cache_creation_1h_tokens=1000
        )
        assert cost == _approx(1000 * 2.5 / PER_M)

    def test_one_hour_count_above_total_is_capped(self):
        cost = get_chat_model_cost(
            MODEL,
            _bundled_pricing(),
            0,
            0,
            cache_creation_tokens=100,
            cache_creation_1h_tokens=500,
        )
        assert cost == _approx(100 * 4 / PER_M)

    def test_every_claude_one_hour_price_is_twice_input(self):
        for name, entry in _bundled_pricing()["chat"].items():
            if "cacheCreation1hPrice" in entry:
                assert entry["cacheCreation1hPrice"] == _approx(
                    2 * entry["promptPrice"]
                ), name


class _StreamScope:
    def __init__(self):
        self._timestamps = []
        self._start_time = 0.0
        self._ttft = 0
        self._response_id = ""
        self._response_model = ""
        self._response_role = ""
        self._input_tokens = 0
        self._output_tokens = 0
        self._cache_creation_input_tokens = 0
        self._cache_read_input_tokens = 0
        self._finish_reason = ""
        self._llmresponse = ""
        self._tool_calls_by_index = None


def _message_start(usage):
    return {
        "type": "message_start",
        "message": {"id": "msg_01", "model": MODEL, "role": "assistant", "usage": usage},
    }


SPLIT_USAGE = {
    "input_tokens": 200,
    "cache_creation_input_tokens": 9000,
    "cache_creation": {"ephemeral_5m_input_tokens": 0, "ephemeral_1h_input_tokens": 9000},
    "cache_read_input_tokens": 0,
}


class TestStreaming:
    def test_message_start_records_one_hour_tokens(self):
        scope = _StreamScope()
        process_chunk(scope, _message_start(SPLIT_USAGE))
        assert scope._cache_creation_1h_input_tokens == 9000

    def test_delta_without_split_keeps_message_start_count(self):
        scope = _StreamScope()
        process_chunk(scope, _message_start(SPLIT_USAGE))
        process_chunk(
            scope,
            {"type": "message_delta", "delta": {"stop_reason": "end_turn"},
             "usage": {"output_tokens": 300}},
        )
        assert scope._cache_creation_1h_input_tokens == 9000

    def test_delta_with_split_updates_count(self):
        scope = _StreamScope()
        process_chunk(scope, _message_start(SPLIT_USAGE))
        process_chunk(
            scope,
            {
                "type": "message_delta",
                "delta": {"stop_reason": "end_turn"},
                "usage": {
                    "output_tokens": 300,
                    "cache_creation_input_tokens": 9000,
                    "cache_creation": {
                        "ephemeral_5m_input_tokens": 5000,
                        "ephemeral_1h_input_tokens": 4000,
                    },
                },
            },
        )
        assert scope._cache_creation_1h_input_tokens == 4000

    def test_usage_without_split_records_zero(self):
        scope = _StreamScope()
        process_chunk(
            scope,
            _message_start({"input_tokens": 10, "cache_creation_input_tokens": 50}),
        )
        assert scope._cache_creation_1h_input_tokens == 0


class _Span:
    def __init__(self):
        self.attrs = {}

    def set_attribute(self, key, value):
        self.attrs[key] = value

    def set_status(self, _status):
        pass


def test_span_cost_uses_one_hour_rate():
    scope = _StreamScope()
    process_chunk(scope, _message_start(SPLIT_USAGE))
    process_chunk(
        scope,
        {"type": "message_delta", "delta": {"stop_reason": "end_turn"},
         "usage": {"output_tokens": 300}},
    )
    scope._end_time = 0.0
    scope._tbt = 0
    scope._server_address, scope._server_port = "api.anthropic.com", 443
    scope._kwargs = {"messages": [{"role": "user", "content": "hi"}], "model": MODEL}
    scope._span = _Span()

    OpenlitConfig.reset_to_defaults()
    common_chat_logic(
        scope,
        pricing_info=_bundled_pricing(),
        environment=None,
        application_name="",
        metrics=None,
        capture_message_content=False,
        disable_metrics=True,
        version="",
        is_stream=True,
        event_provider=None,
    )

    assert scope._span.attrs[SemanticConvention.GEN_AI_USAGE_COST] == _approx(0.0394)
