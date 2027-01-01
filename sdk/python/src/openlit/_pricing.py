"""Model pricing.

A price list ships with the package, so prices are available immediately. The
current list is fetched in the background and never delays ``init()`` or a call.
"""

import atexit
import json
import logging
import threading
import urllib.request
from functools import lru_cache
from importlib import resources
from typing import Any
from urllib.parse import urlparse

from opentelemetry.instrumentation.utils import suppress_instrumentation

logger = logging.getLogger(__name__)

PRICING_URL = (
    "https://raw.githubusercontent.com/openlit/openlit/main/assets/pricing.json"
)

# The most an app that ends right after starting waits for the download.
_EXIT_SECONDS = 1.0

# Model makers whose list prices the optional ``llm-prices`` table may supply.
# Hosts of open-weight models are left out, so that a self-hosted model is never
# billed at a third party's rate. Bedrock rows only match Bedrock's own model ids.
_FALLBACK_PROVIDERS = frozenset(
    "anthropic bedrock cohere deepseek google mistral openai xai".split()  # noqa: SIM905
)


class Pricing:
    """Looks up what a call cost, in USD. Every method returns None when unpriced."""

    def __init__(self) -> None:
        self._table: dict[str, dict[str, Any]] = {}

    def load(self, source: str | None = None) -> None:
        """Load prices from a file or URL, or the default list when None."""
        if source and not _is_url(source):
            self.set(_read_file(source))
            return
        if not source:
            self.set(_read_bundled())
        thread = threading.Thread(
            target=self._refresh,
            args=(source or PRICING_URL,),
            name="openlit-pricing",
            daemon=True,
        )
        thread.start()
        # Python can crash if it exits while a thread is loading certificates.
        atexit.register(thread.join, _EXIT_SECONDS)

    def set(self, table: dict[str, Any]) -> None:
        """Replace the whole price list."""
        self._table = table if isinstance(table, dict) else {}

    def _refresh(self, url: str) -> None:
        try:
            # Our own request must not show up in the app's traces.
            with (
                suppress_instrumentation(),
                urllib.request.urlopen(url, timeout=10) as response,
            ):
                table = json.load(response)
        except Exception as error:  # pylint: disable=broad-except
            logger.debug("Could not refresh pricing from %s: %s", url, error)
            return
        if isinstance(table, dict) and any(
            isinstance(table.get(kind), dict) and table[kind]
            for kind in ("chat", "embeddings", "images", "audio", "videos")
        ):
            self._table = table

    def _find(self, kind: str, *models: str | None) -> Any:
        prices = self._table.get(kind) or {}
        for model in models:
            if not model:
                continue
            if model in prices:
                return prices[model]
            # Gateways prefix the maker: "openai/gpt-4o".
            if "/" in model and (short := model.split("/", 1)[1]) in prices:
                return prices[short]
        return None

    def chat(
        self,
        *models: str | None,
        input_tokens: int = 0,
        output_tokens: int = 0,
        cache_read_tokens: int = 0,
        cache_write_tokens: int = 0,
        hour_cache_write_tokens: int = 0,
    ) -> float | None:
        """Price a model call.

        ``input_tokens`` includes cached tokens, as the GenAI conventions
        require. Cached tokens are repriced only when the model lists a price.
        ``hour_cache_write_tokens`` are those of the writes that last an hour.
        """
        price = self._find("chat", *models)
        if price is None:
            price = next(filter(None, map(_fallback, filter(None, models))), None)
        if price is None:
            return None
        if _is_long(input_tokens, long := price.get("longContext")):
            price = {**price, **long}
        hour = 0
        if price.get("cacheCreation1hPrice") is not None:
            hour = min(hour_cache_write_tokens, cache_write_tokens)
        cost, plain = 0.0, input_tokens
        for tokens, key in (
            (cache_read_tokens, "cacheReadPrice"),
            (cache_write_tokens - hour, "cacheCreationPrice"),
            (hour, "cacheCreation1hPrice"),
        ):
            if tokens and price.get(key) is not None:
                cost += tokens * price[key]
                plain -= tokens
        cost += max(plain, 0) * (price.get("promptPrice") or 0)
        cost += output_tokens * (price.get("completionPrice") or 0)
        return cost / 1000

    def embedding(self, *models: str | None, input_tokens: int) -> float | None:
        """Price an embeddings call."""
        price = self._find("embeddings", *models)
        return None if price is None else input_tokens * price / 1000

    def image(
        self, model: str | None, size: str, quality: str, count: int = 1
    ) -> float | None:
        """Price generated images."""
        price = self._find("images", model)
        try:
            return None if price is None else price[quality][size] * count
        except (KeyError, TypeError):
            return None

    def audio(
        self,
        model: str | None,
        *,
        characters: int | None = None,
        seconds: float | None = None,
    ) -> float | None:
        """Price speech by characters, or a transcription by seconds."""
        price = self._find("audio", model)
        if price is None:
            return None
        if characters is not None:
            return characters * price / 1000
        return None if seconds is None else seconds * price

    def video(self, model: str | None, seconds: float) -> float | None:
        """Price generated video."""
        price = self._find("videos", model)
        return seconds * price if isinstance(price, (int, float)) else None


def _is_long(input_tokens: int, long: Any) -> bool:
    """Whether a request is over the limit from which other prices apply."""
    threshold = long.get("threshold") if isinstance(long, dict) else None
    if isinstance(threshold, bool) or not isinstance(threshold, (int, float)):
        return False
    return 0 < threshold < input_tokens


def _is_url(source: str) -> bool:
    return urlparse(source).scheme in ("http", "https")


def _read_file(path: str) -> dict[str, Any]:
    try:
        with open(path, encoding="utf-8") as file:
            return json.load(file)
    except (OSError, ValueError) as error:
        logger.error("Could not read pricing file %s: %s", path, error)
        return {}


def _read_bundled() -> dict[str, Any]:
    return json.loads(
        resources.files("openlit").joinpath("pricing.json").read_text("utf-8")
    )


@lru_cache(maxsize=512)
def _fallback(model: str) -> dict[str, float] | None:
    """Price a model from the optional ``llm-prices`` package."""
    try:
        import llm_prices  # pylint: disable=import-outside-toplevel

        price = llm_prices.lookup(model)
    except Exception:  # pylint: disable=broad-except
        return None
    if (
        price is None
        or price.provider not in _FALLBACK_PROVIDERS
        or price.input is None
        or price.output is None
    ):
        return None
    result = {
        "promptPrice": price.input / 1000,
        "completionPrice": price.output / 1000,
    }
    if price.cache_read is not None:
        result["cacheReadPrice"] = price.cache_read / 1000
    if (cache_write := price.cache_write.get("5m")) is not None:
        result["cacheCreationPrice"] = cache_write / 1000
    if (hour := price.cache_write.get("1h")) is not None:
        result["cacheCreation1hPrice"] = hour / 1000
    return result


pricing = Pricing()
