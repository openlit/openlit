"""Crawl4AI: pages and sites crawled."""

from typing import Any

from opentelemetry.util.genai.types import Error

from openlit._chat import get
from openlit._integration import Call, Integration, Patch, outermost

_FIELDS = ("url", "status_code", "extracted_content", "error_message")


def _start(tool: str):
    def start(call: Call) -> Any:
        invocation = call.handler.tool(
            f"crawl4ai_{tool}", tool_type="extension", _attach_to_context=False
        )
        if call.capture_content:
            params = call.params
            urls = params.get("urls")
            invocation.arguments = (
                {"url": params.get("url") or params.get("start_url")}
                if urls is None
                else {"urls": urls}
            )
        return invocation

    return outermost(start)


class _Pages:
    """Collects the pages of a crawl."""

    def __init__(self, call: Call) -> None:
        self._capture = call.capture_content
        self._pages: list[dict[str, Any]] = []
        self._succeeded = False
        self._error: Any = None

    def add(self, page: Any) -> None:
        """Read one page."""
        if get(page, "success"):
            self._succeeded = True
        elif self._error is None:
            self._error = page
        if self._capture:
            fields = {name: get(page, name) for name in _FIELDS}
            # Markdown is a string that also carries its variants.
            fields["markdown"] = str(get(page, "markdown") or "") or None
            self._pages.append({k: v for k, v in fields.items() if v is not None})

    def finish(self, invocation: Any) -> None:
        """Record the pages. Crawl4AI reports failures in them, never raising."""
        if self._capture:
            invocation.tool_result = self._pages
        if self._error is not None and not self._succeeded:
            status = get(self._error, "status_code")
            invocation.fail(
                Error(
                    message=get(self._error, "error_message"),
                    type=str(status) if status and status >= 400 else "crawl_failed",
                )
            )


def _finish(invocation: Any, response: Any, call: Call) -> None:
    pages = _Pages(call)
    for page in response:
        pages.add(page)
    pages.finish(invocation)


class Crawl4AIInstrumentor(Integration):
    """Records Crawl4AI crawls as tool executions.

    Model calls made to extract content go through LiteLLM, which has its own
    instrumentation, and nest inside the crawl.
    """

    name = "crawl4ai"
    requires = ("crawl4ai >= 0.5.0",)
    patches = [
        Patch(module, f"{cls}.{method}", _start(tool), _finish, _Pages)
        for module, cls, method, tool in (
            ("crawl4ai.async_webcrawler", "AsyncWebCrawler", "arun", "arun"),
            ("crawl4ai.async_webcrawler", "AsyncWebCrawler", "arun_many", "arun_many"),
            # With a deep crawl strategy, arun() hands over to these.
            (
                "crawl4ai.deep_crawling.base_strategy",
                "DeepCrawlStrategy",
                "arun",
                "deep_crawl",
            ),
            (
                "crawl4ai.deep_crawling.bff_strategy",
                "BestFirstCrawlingStrategy",
                "arun",
                "deep_crawl",
            ),
        )
    ]
