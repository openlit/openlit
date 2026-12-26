"""Prem AI: chat."""

from openlit._chat import ChatStream, read_response, start_chat
from openlit._integration import Integration, Patch


class PremAIInstrumentor(Integration):
    """Records Prem AI chat."""

    name = "premai"
    requires = ("premai >= 0.4.0",)
    lazy = True
    patches = [
        Patch(
            "premai.resources.chat",
            f"{kind}ChatResource.completions",
            start_chat("premai"),
            read_response,
            ChatStream,
        )
        for kind in ("", "Async")
    ]
