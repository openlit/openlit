"""Anthropic next to the spans its own client makes, against a local server."""

import pytest
from opentelemetry.instrumentation.genai.anthropic import AnthropicInstrumentor

from openlit._pricing import pricing
from openlit.instrumentation.anthropic import AnthropicSpansInstrumentor

anthropic = pytest.importorskip("anthropic")

CALL = {
    "model": "priced-model",
    "max_tokens": 100,
    "messages": [{"role": "user", "content": "Weather in Paris?"}],
}
USAGE = {"input_tokens": 1000, "output_tokens": 100}
MESSAGE = {
    "id": "m1",
    "type": "message",
    "role": "assistant",
    "model": "priced-model",
    "content": [{"type": "text", "text": "Sunny"}],
    "stop_reason": "end_turn",
    "stop_sequence": None,
    "usage": USAGE,
}


def reply(path, body):
    """Answer a request, streaming if asked."""
    if "count_tokens" in path:
        return {"input_tokens": 7}
    if not body.get("stream"):
        return MESSAGE
    start = {**MESSAGE, "content": [], "stop_reason": None}
    delta = {"stop_reason": "end_turn", "stop_sequence": None}
    return [
        {"type": "message_start", "message": start},
        {"type": "message_delta", "delta": delta, "usage": USAGE},
        {"type": "message_stop"},
    ]


@pytest.fixture(name="options")
def _options(telemetry, server):
    telemetry.instrument(AnthropicInstrumentor)
    telemetry.instrument(AnthropicSpansInstrumentor)
    server.reply = reply
    own = {"tracer_provider": telemetry.tracer_provider}
    return {
        "api_key": "test",
        "base_url": server.url,
        "max_retries": 0,
        "open_telemetry": own,
    }


def names(telemetry):
    """Name every span."""
    return [span.name for span in telemetry.spans()]


async def test_one_span_for_each_call(options, telemetry):
    """Plain and streaming calls, sync and async, are each recorded once."""
    client = anthropic.Anthropic(**options)
    client.messages.create(**CALL)
    client.beta.messages.create(**CALL)
    list(client.messages.create(**CALL, stream=True))
    with client.messages.stream(**CALL) as stream:
        stream.get_final_message()
    async_client = anthropic.AsyncAnthropic(**options)
    await async_client.messages.create(**CALL)
    async with async_client.messages.stream(**CALL) as stream:
        await stream.get_final_message()
    assert names(telemetry) == ["chat priced-model"] * 6
    assert all("gen_ai.usage.cost" in s.attributes for s in telemetry.spans())


def test_calls_only_the_client_records(options, telemetry):
    """Counting tokens is not a model call, and keeps the client's span."""
    client = anthropic.Anthropic(**options)
    client.messages.count_tokens(model="priced-model", messages=CALL["messages"])
    assert names(telemetry) == ["anthropic.messages.count_tokens"]


def test_an_hour_in_the_cache_costs_more(options, telemetry, server):
    """The price differs by how long the cache keeps the tokens, streamed or not."""
    price = {"promptPrice": 1, "completionPrice": 0}
    price |= {"cacheCreationPrice": 1.25, "cacheCreation1hPrice": 2}
    pricing.set({"chat": {"priced-model": price}})
    lifetimes = {"ephemeral_5m_input_tokens": 300, "ephemeral_1h_input_tokens": 200}
    usage = {**USAGE, "input_tokens": 500, "cache_creation_input_tokens": 500}
    message = {**MESSAGE, "usage": {**usage, "cache_creation": lifetimes}}

    def answer(path, body):
        events = reply(path, body)
        if not isinstance(events, list):
            return message
        events[0]["message"] = {**events[0]["message"], "usage": message["usage"]}
        events[1]["usage"] = {"output_tokens": 100}
        return events

    server.reply = answer
    client = anthropic.Anthropic(**options)
    client.messages.create(**CALL)
    list(client.messages.create(**CALL, stream=True))
    for span in telemetry.spans():
        assert span.attributes["gen_ai.usage.cost"] == pytest.approx(1.275)
        assert not any("1h" in key or "hour" in key for key in span.attributes)
    assert len(telemetry.spans()) == 2


def test_raw_stream(options, telemetry):
    """Asking for the raw response of a stream still makes one span."""
    client = anthropic.Anthropic(**options)
    raw = client.messages.with_raw_response.create(**CALL, stream=True)
    assert len(list(raw.parse())) == 3
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.usage.input_tokens"] == 1000


def test_stream_left_early_keeps_the_tokens_reported(options, telemetry):
    """The first event already says how many there were."""
    client = anthropic.Anthropic(**options)
    with client.messages.create(**CALL, stream=True) as stream:
        next(iter(stream))
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.usage.output_tokens"] == 100
    assert span.attributes["gen_ai.response.finish_reasons"] == ("interrupted",)
