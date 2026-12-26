"""TypeSafe AI: System One, which answers typed questions about a state."""

import json
from typing import Any

from opentelemetry.semconv._incubating.attributes.gen_ai_attributes import (
    GenAiOutputTypeValues,
)
from opentelemetry.util.genai.utils import object_to_any_value

from openlit._chat import get, server, text
from openlit._integration import Call, Integration, Patch
from openlit._media import set_text_output, start_media
from openlit._responses import read_responses_usage


def _json(value: Any) -> str:
    return json.dumps(object_to_any_value(value), default=str)


def _server(client: Any) -> dict[str, Any]:
    return server(get(client, "_config", "base_url"))


def _start(call: Call) -> Any:
    params = call.params
    prompt = None
    if call.capture_content:
        prompt = _json({key: params.get(key) for key in ("state", "questions")})
    return start_media(
        call,
        "typesafe",
        GenAiOutputTypeValues.JSON,
        model=params.get("model") or get(call.instance, "_config", "default_model"),
        prompt=prompt,
        find_server=_server,
    )


def finish_system_one(invocation: Any, response: Any, call: Call) -> None:
    """Record the answers and their usage."""
    invocation.response_model_name = text(get(response, "model"))
    read_responses_usage(invocation, get(response, "usage"))
    if call.capture_content:
        set_text_output(invocation, _json(get(response, "answers")), call)


class TypeSafeInstrumentor(Integration):
    """Records TypeSafe System One calls."""

    name = "typesafe"
    requires = ("typesafe-sdk >= 0.6.0",)
    patches = [
        Patch(
            "typesafe_sdk",
            f"{kind}TypeSafeClient.system_one",
            _start,
            finish_system_one,
        )
        for kind in ("", "Async")
    ]
