"""What ships in the package."""

import subprocess
import sys
from pathlib import Path

import openlit

ROOT = Path(__file__).parents[3]


def test_bundled_prices_are_current():
    """The package carries a copy of assets/pricing.json for offline use.

    To update it: cp assets/pricing.json sdk/python/src/openlit/pricing.json
    """
    bundled = Path(openlit.__file__).with_name("pricing.json")
    assert bundled.read_bytes() == (ROOT / "assets/pricing.json").read_bytes()


def test_import_stays_light():
    """Importing OpenLIT must not import the libraries it can instrument."""
    heavy = "openai anthropic langchain_core google.genai requests pydantic numpy"
    code = (
        f"import sys, openlit; print([m for m in {heavy.split()} if m in sys.modules])"
    )
    result = subprocess.run(
        [sys.executable, "-c", code], capture_output=True, text=True, check=True
    )
    assert result.stdout.strip() == "[]"
