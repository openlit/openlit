"""Firecrawl, against a local server."""

import pytest

from openlit.instrumentation.firecrawl import FirecrawlInstrumentor

firecrawl = pytest.importorskip("firecrawl")

PAGE = {"markdown": "# Hi", "html": "<h1>Hi</h1>", "metadata": {"title": "Hi"}}


def reply(path, _body):
    """Answer the scrape, search and crawl calls."""
    if path.endswith("/search"):
        return {"success": True, "data": {"web": [{"url": "https://a.test"}]}}
    if path.endswith("/crawl"):
        return {"success": True, "id": "job", "url": "https://a.test"}
    if "/crawl/" in path:
        return {
            "success": True,
            "status": "completed",
            "completed": 1,
            "total": 1,
            "data": [PAGE],
        }
    return {"success": True, "data": PAGE}


def test_scrape(telemetry, server):
    """A scrape is a tool execution with its arguments and result."""
    telemetry.instrument(FirecrawlInstrumentor)
    server.reply = reply
    client = firecrawl.Firecrawl(api_key="secret", api_url=server.url)
    client.scrape(
        "https://a.test", formats=["markdown"], headers={"Authorization": "hidden"}
    )
    (span,) = telemetry.spans()
    assert span.name == "execute_tool firecrawl_scrape"
    assert span.attributes["gen_ai.tool.type"] == "extension"
    arguments = span.attributes["gen_ai.tool.call.arguments"]
    assert arguments == {"url": "https://a.test", "formats": ("markdown",)}
    result = span.attributes["gen_ai.tool.call.result"]["value"]
    assert result["markdown"] == "# Hi"
    assert "html" not in result
    recorded = str(dict(span.attributes))
    assert "secret" not in recorded
    assert "hidden" not in recorded
    assert "gen_ai.execute_tool.duration" in telemetry.metrics()


def test_crawl_is_one_span(telemetry, server):
    """crawl() starts a job and waits for it; the app made one call."""
    telemetry.instrument(FirecrawlInstrumentor)
    server.reply = reply
    client = firecrawl.Firecrawl(api_key="test", api_url=server.url)
    client.crawl("https://a.test", limit=1, poll_interval=1)
    client.search("tea")
    crawl, search = telemetry.spans()
    assert crawl.name == "execute_tool firecrawl_crawl"
    assert "# Hi" in str(crawl.attributes["gen_ai.tool.call.result"])
    assert search.name == "execute_tool firecrawl_search"


async def test_async(telemetry, server):
    """The async client is recorded the same way, one span a call."""
    telemetry.instrument(FirecrawlInstrumentor)
    server.reply = reply
    client = firecrawl.AsyncFirecrawl(api_key="test", api_url=server.url)
    await client.scrape("https://a.test")
    await client.crawl(url="https://a.test", poll_interval=1)
    names = [span.name for span in telemetry.spans()]
    assert names == ["execute_tool firecrawl_scrape", "execute_tool firecrawl_crawl"]


def test_v1_client(telemetry, server):
    """The older client the package still ships is recorded too."""
    telemetry.instrument(FirecrawlInstrumentor)
    server.reply = reply
    client = firecrawl.V1FirecrawlApp(api_key="test", api_url=server.url)
    client.scrape_url("https://a.test")
    (span,) = telemetry.spans()
    assert span.name == "execute_tool firecrawl_scrape"


def test_error(telemetry, server):
    """A failed call is recorded and still raises."""
    telemetry.instrument(FirecrawlInstrumentor)
    server.reply = lambda path, body: 402
    client = firecrawl.Firecrawl(api_key="test", api_url=server.url)
    with pytest.raises(Exception, match="(?i)payment|402"):
        client.scrape("https://a.test")
    (span,) = telemetry.spans()
    assert "PaymentRequired" in span.attributes["error.type"]


def test_every_target_exists(telemetry):
    """The installed version has every method that is patched."""
    instance = telemetry.instrument(FirecrawlInstrumentor)
    assert len(instance._patched) == len(instance.patches)
