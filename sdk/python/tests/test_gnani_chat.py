"""Exercise Evon's public OpenAI-compatible clients without a service key."""

# pylint: disable=missing-function-docstring
import json

from importlib import import_module
import pytest
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from openlit._config import OpenlitConfig
from openlit.instrumentation.openai import OpenAIInstrumentor

openai = pytest.importorskip("openai")
httpx = import_module(openai.DefaultHttpxClient.__mro__[1].__module__.split(".")[0])
HOST = "https://api.vachana.ai/v1"
REQUEST = {
    "model": "evon-v3.5",
    "messages": [{"role": "user", "content": "private prompt"}],
}
USAGE = {"prompt_tokens": 7, "completion_tokens": 4, "total_tokens": 11}


@pytest.fixture(name="traces")
def fixture_traces(request):
    OpenlitConfig()
    provider = TracerProvider()
    exporter = InMemorySpanExporter()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    instrumentor = OpenAIInstrumentor()
    instrumentor.instrument(
        tracer_provider=provider,
        disable_metrics=True,
        disable_events=True,
        pricing_info={
            "chat": {
                "evon-v3.5": getattr(
                    request, "param", {"promptPrice": 1, "completionPrice": 2}
                )
            }
        },
    )
    yield exporter
    instrumentor.uninstrument()


def response(request):
    payload = json.loads(request.content)
    base = {"id": "id", "model": "evon-v3.5", "created": 1}
    if payload["stream"]:
        chunks = [
            {
                **base,
                "choices": [
                    {
                        "index": 0,
                        "delta": {"reasoning": "hidden", "content": "answer"},
                        "finish_reason": "stop",
                    }
                ],
            },
            {**base, "choices": [], "usage": USAGE},
        ]
        data = (
            "".join(f"data: {json.dumps(part)}\n\n" for part in chunks)
            + "data: [DONE]\n\n"
        )
        return httpx.Response(
            200, text=data, headers={"content-type": "text/event-stream"}
        )
    return httpx.Response(
        200,
        json={
            **base,
            "choices": [
                {
                    "index": 0,
                    "finish_reason": "stop",
                    "message": {
                        "role": "assistant",
                        "reasoning": "hidden",
                        "tool_calls": [
                            {
                                "id": "call",
                                "type": "function",
                                "function": {"name": "lookup", "arguments": "{}"},
                            }
                        ],
                    },
                }
            ],
            "usage": USAGE,
        },
    )


def check(span):
    assert span.name == "chat evon-v3.5"
    assert span.attributes["gen_ai.provider.name"] == "gnani"
    assert span.attributes["gen_ai.response.finish_reasons"] == ("stop",)
    assert span.attributes["gen_ai.usage.input_tokens"] == 7
    assert span.attributes["gen_ai.usage.output_tokens"] == 4
    assert span.attributes["gen_ai.usage.cost"] == pytest.approx(0.015)
    assert "private" not in span.to_json() and "hidden" not in span.to_json()


def test_gnani_subclass_and_openai_stream(traces):
    llm = pytest.importorskip("gnani.llm")
    http = httpx.Client(transport=httpx.MockTransport(response))
    with llm.GnaniLLMClient(api_key="dummy", http_client=http) as client:
        result = client.chat.completions.create(**REQUEST)
        assert result.choices[0].message.tool_calls[0].function.name == "lookup"
        with client.chat.completions.create(**REQUEST, stream=True) as stream:
            assert isinstance(stream, openai.Stream)
            assert len(list(stream)) == 2
    spans = traces.get_finished_spans()
    assert len(spans) == 2
    for span in spans:
        check(span)
    assert spans[0].attributes["gnani.response.tool_calls"] == 1


@pytest.mark.asyncio
async def test_async_native_stream_and_early_close(traces):
    http = httpx.AsyncClient(transport=httpx.MockTransport(response))
    async with openai.AsyncOpenAI(
        base_url=HOST, api_key="dummy", http_client=http
    ) as client:
        async with await client.chat.completions.create(
            **REQUEST, stream=True
        ) as stream:
            assert isinstance(stream, openai.AsyncStream)
            assert len([part async for part in stream]) == 2
        async with await client.chat.completions.create(**REQUEST, stream=True):
            pass
    done, closed = traces.get_finished_spans()
    check(done)
    assert "gen_ai.usage.cost" not in closed.attributes


@pytest.mark.parametrize(
    "host,disabled,expected",
    [
        (HOST, ["openai"], "gnani"),
        (HOST, ["gnani"], None),
        ("https://api.vachana.ai.example/v1", ["openai"], None),
        ("https://api.openai.com/v1", ["gnani"], "openai"),
    ],
)
def test_shared_openai_hook_respects_provider_opt_out(
    monkeypatch, host, disabled, expected
):
    from opentelemetry import trace
    from openlit import instrument_if_available

    config = OpenlitConfig()
    provider = TracerProvider()
    exporter = InMemorySpanExporter()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    monkeypatch.setattr(
        trace, "get_tracer", lambda *args, **kwargs: provider.get_tracer("test")
    )
    monkeypatch.setattr(config, "disable_metrics", True)
    monkeypatch.setattr(config, "disable_events", True)
    instrumentor = OpenAIInstrumentor()
    instrument_if_available("openai", instrumentor, config, disabled)
    try:
        with openai.OpenAI(
            api_key="dummy",
            base_url=host,
            http_client=httpx.Client(transport=httpx.MockTransport(response)),
        ) as client:
            client.chat.completions.create(**REQUEST, stream=False)
        spans = exporter.get_finished_spans()
        assert [span.attributes["gen_ai.provider.name"] for span in spans] == (
            [expected] if expected else []
        )
    finally:
        instrumentor.uninstrument()


def test_structured_and_raw_helpers_observe_only_public_message_fields(traces):
    host = httpx.Client(
        transport=httpx.MockTransport(
            lambda req: httpx.Response(
                200,
                json={
                    "id": "id",
                    "model": "evon-v3.5",
                    "created": 1,
                    "usage": USAGE,
                    "choices": [
                        {
                            "index": 0,
                            "finish_reason": "stop",
                            "message": {
                                "role": "assistant",
                                "content": "hello",
                                "reasoning": "hidden reasoning marker",
                            },
                        }
                    ],
                },
            )
        )
    )
    with openai.OpenAI(api_key="dummy", base_url=HOST, http_client=host) as client:
        parsed = client.chat.completions.parse(**REQUEST)
        assert parsed.choices[0].message.content == "hello"
        raw = client.chat.completions.with_raw_response.create(**REQUEST, stream=False)
        assert raw.parse().choices[0].message.content == "hello"
    spans = traces.get_finished_spans()
    assert len(spans) == 2
    for span in spans:
        check(span)


@pytest.mark.parametrize(
    "traces",
    [
        1,
        {"promptPrice": float("inf"), "completionPrice": 1},
        {"promptPrice": 1, "completionPrice": 1, "cacheReadPrice": -1},
    ],
    indirect=True,
)
def test_invalid_optional_pricing_leaves_the_provider_result_intact(traces):
    with openai.OpenAI(
        api_key="dummy",
        base_url=HOST,
        http_client=httpx.Client(transport=httpx.MockTransport(response)),
    ) as client:
        result = client.chat.completions.create(**REQUEST, stream=False)
    assert result.id == "id"
    (span,) = traces.get_finished_spans()
    assert "gen_ai.usage.cost" not in span.attributes
