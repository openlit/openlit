"""Firecrawl: pages scraped, crawled, searched and extracted."""

from typing import Any

from openlit._integration import Call, Integration, Patch, outermost

# Only these arguments are recorded: others can hold headers and credentials.
_ARGUMENTS = ("url", "urls", "query", "prompt", "search", "limit", "schema", "formats")
_LARGE = {"html", "raw_html", "rawHtml", "screenshot", "audio", "video"}


def _start(tool: str):
    def start(call: Call) -> Any:
        invocation = call.handler.tool(
            f"firecrawl_{tool}", tool_type="extension", _attach_to_context=False
        )
        if call.capture_content:
            params = call.params
            invocation.arguments = {
                name: value
                for name in _ARGUMENTS
                if (value := params.get(name)) is not None
            }
        return invocation

    return outermost(start)


def _finish(invocation: Any, response: Any, call: Call) -> None:
    if call.capture_content:
        invocation.tool_result = _readable(response)


def _readable(value: Any) -> Any:
    """Drop empty fields, and page sources and images."""
    if hasattr(type(value), "model_dump"):
        value = value.model_dump(exclude_none=True)
    if isinstance(value, dict):
        return {
            key: _readable(item) for key, item in value.items() if key not in _LARGE
        }
    return [_readable(item) for item in value] if isinstance(value, list) else value


# Methods of the current client, and of the v1 client the package still ships.
# The ones that only poll or cancel a job are left out.
_V2 = {
    name: name
    for name in (
        "scrape",
        "search",
        "map",
        "crawl",
        "start_crawl",
        "batch_scrape",
        "start_batch_scrape",
        "extract",
        "start_extract",
        "agent",
        "start_agent",
        "parse",
    )
}
_V1 = {
    "scrape_url": "scrape",
    "search": "search",
    "map_url": "map",
    "crawl_url": "crawl",
    "async_crawl_url": "start_crawl",
    "batch_scrape_urls": "batch_scrape",
    "async_batch_scrape_urls": "start_batch_scrape",
    "extract": "extract",
    "async_extract": "start_extract",
    "deep_research": "deep_research",
}


class FirecrawlInstrumentor(Integration):
    """Records Firecrawl calls as tool executions, named as in its MCP server."""

    name = "firecrawl"
    requires = ("firecrawl-py >= 4.0.0",)
    patches = [
        Patch(module, f"{cls}.{method}", _start(tool), _finish)
        for module, cls, methods in (
            ("firecrawl.v2.client", "FirecrawlClient", _V2),
            ("firecrawl.v2.client_async", "AsyncFirecrawlClient", _V2),
            ("firecrawl.v1.client", "V1FirecrawlApp", _V1),
            ("firecrawl.v1.client", "AsyncV1FirecrawlApp", _V1),
        )
        for method, tool in methods.items()
    ]
