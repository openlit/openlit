"""Crawl4AI, on made-up pages instead of a browser."""

import os
import tempfile

import pytest

from openlit.instrumentation.crawl4ai import Crawl4AIInstrumentor

os.environ["CRAWL4_AI_BASE_DIRECTORY"] = tempfile.mkdtemp()
os.environ["CRAWL4AI_NO_CLOUD_NOTICE"] = "1"
crawl4ai = pytest.importorskip("crawl4ai")

# Crawl4AI takes a page with little text for a blocked one.
TEXT = "Welcome to a page with plenty to read. " * 20
SITE = {
    "https://a.test/": f'<h1>Home</h1><p>{TEXT}</p><a href="https://a.test/b">b</a>',
    "https://a.test/b": f"<h1>Second</h1><p>{TEXT}</p>",
}


class Pages(crawl4ai.async_crawler_strategy.AsyncCrawlerStrategy):
    """Serves the pages of SITE."""

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_error):
        return None

    async def crawl(self, url, **_kwargs):
        """Return one page."""
        if url not in SITE:
            raise RuntimeError("No such page")
        html = f"<html><body>{SITE[url]}</body></html>"
        return crawl4ai.async_crawler_strategy.AsyncCrawlResponse(
            html=html, response_headers={}, status_code=200
        )


@pytest.fixture(name="crawler")
async def _crawler(telemetry):
    telemetry.instrument(Crawl4AIInstrumentor)
    async with crawl4ai.AsyncWebCrawler(crawler_strategy=Pages()) as crawler:
        yield crawler


def config(**options):
    """Configure a quiet crawl that uses no cache."""
    return crawl4ai.CrawlerRunConfig(
        cache_mode=crawl4ai.CacheMode.BYPASS, verbose=False, **options
    )


async def test_one_page(crawler, telemetry):
    """A page is a tool execution, and the app gets Crawl4AI's own result."""
    result = await crawler.arun("https://a.test/", config=config())
    assert result.success
    assert type(result).__name__ == "CrawlResultContainer"
    (span,) = telemetry.spans()
    assert span.name == "execute_tool crawl4ai_arun"
    assert span.attributes["gen_ai.tool.type"] == "extension"
    arguments = span.attributes["gen_ai.tool.call.arguments"]
    assert arguments == {"url": "https://a.test/"}
    (page,) = span.attributes["gen_ai.tool.call.result"]["value"]
    assert page["status_code"] == 200
    assert "Welcome" in page["markdown"]


async def test_failed_page(crawler, telemetry):
    """Crawl4AI does not raise, but the crawl did fail."""
    result = await crawler.arun("https://a.test/missing", config=config())
    assert not result.success
    (span,) = telemetry.spans()
    assert not span.status.is_ok
    assert span.attributes["error.type"] == "crawl_failed"


async def test_many_pages(crawler, telemetry):
    """arun_many() calls arun() for each page; the app made one call."""
    results = await crawler.arun_many(list(SITE), config=config())
    assert len(results) == 2
    (span,) = telemetry.spans()
    assert span.name == "execute_tool crawl4ai_arun_many"
    assert len(span.attributes["gen_ai.tool.call.result"]["value"]) == 2


async def test_streamed_pages(crawler, telemetry):
    """The span lasts until the last page is read."""
    stream = await crawler.arun_many(list(SITE), config=config(stream=True))
    assert not telemetry.spans()
    assert len([page async for page in stream]) == 2
    (span,) = telemetry.spans()
    assert len(span.attributes["gen_ai.tool.call.result"]["value"]) == 2


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("strategy", ["BFS", "DFS", "BestFirst"])
async def test_deep_crawl_is_one_span(crawler, telemetry, strategy, stream):
    """A deep crawl takes another path through the library, with many pages."""
    names = {"BestFirst": "BestFirstCrawlingStrategy"}
    name = names.get(strategy, f"{strategy}DeepCrawlStrategy")
    options = config(
        deep_crawl_strategy=getattr(crawl4ai, name)(max_depth=1), stream=stream
    )
    results = await crawler.arun("https://a.test/", config=options)
    pages = [page async for page in results] if stream else list(results)
    assert len(pages) == 2
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.tool.call.arguments"] == {"url": "https://a.test/"}
    assert len(span.attributes["gen_ai.tool.call.result"]["value"]) == 2


def test_every_target_exists(telemetry):
    """The installed version has every method that is patched."""
    instance = telemetry.instrument(Crawl4AIInstrumentor)
    assert len(instance._patched) == len(instance.patches)
