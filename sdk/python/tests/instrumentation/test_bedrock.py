"""Bedrock: what is added to OpenTelemetry's instrumentation, on a stubbed client."""

import io
import json

import pytest

from openlit._pricing import pricing

boto3 = pytest.importorskip("boto3")
# pylint: disable=wrong-import-position
from botocore.response import StreamingBody
from opentelemetry.instrumentation.genai.bedrock import BedrockInstrumentor

CONVERSE = {
    "inputTokens": 500,
    "outputTokens": 0,
    "totalTokens": 1000,
    "cacheWriteInputTokens": 500,
    "cacheDetails": [
        {"ttl": "5m", "inputTokens": 300},
        {"ttl": "1h", "inputTokens": 200},
    ],
}
CLAUDE = {
    "input_tokens": 500,
    "output_tokens": 0,
    "cache_creation_input_tokens": 500,
    "cache_creation": {"ephemeral_1h_input_tokens": 200},
}
ANSWER = {
    "converse": {
        "output": {"message": {"role": "assistant", "content": [{"text": "Hi"}]}},
        "stopReason": "end_turn",
        "usage": CONVERSE,
    },
    "converse_stream": {
        "stream": [
            {"messageStart": {"role": "assistant"}},
            {"messageStop": {"stopReason": "end_turn"}},
            {"metadata": {"usage": CONVERSE}},
        ]
    },
    "invoke_model": {"usage": CLAUDE},
    "invoke_model_with_response_stream": {
        "body": [
            {"chunk": {"bytes": json.dumps(event).encode()}}
            for event in (
                {"type": "message_start", "message": {"usage": CLAUDE}},
                {"type": "message_stop"},
            )
        ]
    },
}


@pytest.mark.parametrize("operation", ANSWER)
def test_an_hour_in_the_cache_costs_more(monkeypatch, telemetry, operation):
    """However the model is called, the price knows how long the cache lasts."""
    price = {"promptPrice": 1, "completionPrice": 0}
    price |= {"cacheCreationPrice": 1.25, "cacheCreation1hPrice": 2}
    pricing.set({"chat": {"anthropic.claude": price}})
    telemetry.instrument(BedrockInstrumentor)
    client = boto3.client(
        "bedrock-runtime",
        region_name="us-east-1",
        aws_access_key_id="test",
        aws_secret_access_key="test",
    )
    answer = ANSWER[operation]
    if operation == "invoke_model":
        body = json.dumps(answer).encode()
        answer = {"body": StreamingBody(io.BytesIO(body), len(body))}
    # What is beneath the call the instrumentation wraps.
    monkeypatch.setattr(
        client, "_make_request", lambda *_args: (_Response(), dict(answer))
    )
    if "converse" in operation:
        request = {"messages": [{"role": "user", "content": [{"text": "Hi"}]}]}
    else:
        request = {"body": json.dumps({"messages": []})}
    result = getattr(client, operation)(modelId="anthropic.claude", **request)
    if "stream" in operation:
        list(result.get("stream") or result["body"])
    elif operation == "invoke_model":
        result["body"].read()
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.usage.input_tokens"] == 1000
    assert span.attributes["gen_ai.usage.cost"] == pytest.approx(1.275)


class _Response:
    """Botocore looks only at the status."""

    status_code = 200
