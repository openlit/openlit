# pylint: disable=missing-function-docstring, missing-class-docstring, too-few-public-methods
"""
``llm-prices`` is a third-party pricing table used only for offline fallback
pricing. It must stay an opt-in extra pinned to one exact release, and OpenLIT
must import and price without it.
"""

import re
import sys
from pathlib import Path

import pytest

from openlit import __helpers
from openlit.__helpers import _fallback_chat_pricing, get_chat_model_cost

PYPROJECT = Path(__file__).resolve().parents[1] / "pyproject.toml"


@pytest.fixture
def without_llm_prices(monkeypatch):
    # A None entry in sys.modules makes `import llm_prices` raise ImportError.
    monkeypatch.setitem(sys.modules, "llm_prices", None)
    _fallback_chat_pricing.cache_clear()
    yield
    _fallback_chat_pricing.cache_clear()


def test_helpers_do_not_import_llm_prices_at_module_load():
    source = Path(__helpers.__file__).read_text(encoding="utf-8")
    assert not re.search(r"^(import llm_prices|from llm_prices)", source, re.MULTILINE)


@pytest.mark.usefixtures("without_llm_prices")
def test_missing_package_disables_fallback():
    assert __helpers._load_llm_prices() is None
    assert _fallback_chat_pricing("claude-sonnet-4-5-20250929") is None
    assert get_chat_model_cost("claude-sonnet-4-5-20250929", {}, 1000, 500) == 0


@pytest.mark.usefixtures("without_llm_prices")
def test_shipped_pricing_still_applies_without_the_package():
    pricing = {"chat": {"my-model": {"promptPrice": 0.001, "completionPrice": 0.002}}}
    assert get_chat_model_cost("my-model", pricing, 1000, 1000) == pytest.approx(0.003)


def test_pyproject_declares_llm_prices_as_an_exactly_pinned_extra():
    text = PYPROJECT.read_text(encoding="utf-8")
    line = re.search(r"^llm-prices\s*=\s*(.+)$", text, re.MULTILINE)
    assert line, "llm-prices must be declared"
    spec = line.group(1)
    assert "optional = true" in spec
    version = re.search(r'version\s*=\s*"([^"]+)"', spec).group(1)
    assert re.fullmatch(r"=?=?\d+\.\d+\.\d+", version), f"pin one exact release, not a range: {version}"
    assert re.search(r'^pricing\s*=\s*\["llm-prices"\]', text, re.MULTILINE)
