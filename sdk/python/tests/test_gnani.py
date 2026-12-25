"""Exercise Gnani's public clients and inspect the exported spans."""

# pylint: disable=missing-function-docstring,missing-class-docstring
import io
import json
from unittest.mock import Mock

import pytest
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import StatusCode

from openlit._config import OpenlitConfig
from openlit._instrumentors import get_instrumentor_class

stt = pytest.importorskip("gnani.stt")


@pytest.fixture(name="traces")
def fixture_traces(monkeypatch):
    """Install the instrumentor against real public methods with a local exporter."""
    provider = TracerProvider()
    exporter = InMemorySpanExporter()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    OpenlitConfig()
    monkeypatch.setattr(OpenlitConfig, "capture_message_content", False, raising=False)
    instrumentor_type = get_instrumentor_class("gnani")
    assert instrumentor_type is not None
    instrumentor = instrumentor_type()
    instrumentor.instrument(tracer_provider=provider)
    yield exporter
    instrumentor.uninstrument()


@pytest.mark.parametrize("from_bytes", [True, False])
def test_prisma_rest(traces, monkeypatch, from_bytes):
    payload = {
        "transcript": "private phrase",
        "request_id": "request-1",
        "model": "prisma-v3.0",
        "processing_time": 1.23,
    }
    monkeypatch.setattr(
        "requests.post", lambda *a, **kw: Mock(status_code=200, json=lambda: payload)
    )
    client = stt.GnaniSTTClient(api_key="dummy")
    if from_bytes:
        result = client.transcribe_bytes(
            b"audio", "private.wav", "hi-IN", model="prisma-v3.0"
        )
    else:
        result = client.transcribe(io.BytesIO(b"audio"), "hi-IN", model="prisma-v3.0")
    assert result is payload
    (span,) = traces.get_finished_spans()
    assert span.name == "speech_to_text prisma-v3.0"
    assert span.attributes["gen_ai.provider.name"] == "gnani"
    assert span.attributes["gen_ai.request.audio.language"] == "hi-IN"
    assert span.attributes["gen_ai.response.id"] == "request-1"
    assert "gen_ai.usage.cost" not in span.attributes
    assert "gen_ai.request.audio_duration" not in span.attributes
    assert "private" not in json.dumps(dict(span.attributes))


def test_error_preserves_exception_without_recording_response_body(traces, monkeypatch):
    error = RuntimeError("private key and transcript")

    def reject(*args, **kwargs):
        raise error

    monkeypatch.setattr("requests.post", reject)
    with pytest.raises(RuntimeError) as raised:
        stt.GnaniSTTClient(api_key="dummy").transcribe_bytes(b"audio")
    assert raised.value is error
    (span,) = traces.get_finished_spans()
    assert span.status.status_code is StatusCode.ERROR
    assert span.attributes["error.type"] == "RuntimeError"
    assert "private" not in span.to_json()


def test_signed_download_is_lazy_and_suppresses_transport(traces, monkeypatch):
    from gnani.stt.batch import BatchFile
    from opentelemetry.instrumentation.utils import is_http_instrumentation_enabled

    enabled = []

    def download(*args, **kwargs):
        enabled.append(is_http_instrumentation_enabled())
        return Mock(status_code=200, json=lambda: {"full_transcript": "hello"})

    monkeypatch.setattr("requests.get", download)
    item = BatchFile(
        "file",
        "input.wav",
        "COMPLETED",
        transcript_url="https://example.com/?signature=private",
    )
    assert not enabled
    assert item.text == "hello"
    assert enabled == [False]


@pytest.mark.asyncio
async def test_async_batch_charges_reported_duration_once(traces, monkeypatch):
    from gnani.stt import AsyncGnaniSTTBatchClient
    from gnani.stt.batch import GnaniSTTBatchClient

    calls = []

    def request(_client, method, path, **kwargs):
        calls.append((method, path))
        if path.endswith("/files"):
            return {
                "data": [
                    {
                        "file_id": "1",
                        "status": "COMPLETED",
                        "duration_seconds": 2,
                        "transcript_url": "https://example.org/?signature=private",
                    }
                ]
            }
        return {
            "job_id": "job",
            "status": "COMPLETED",
            "config": {"model": "prisma-v3.0"},
        }

    monkeypatch.setattr(
        "requests.get",
        lambda *a, **kw: Mock(
            status_code=200, json=lambda: {"full_transcript": "hello"}
        ),
    )
    monkeypatch.setattr(GnaniSTTBatchClient, "_json", request)
    monkeypatch.setattr(OpenlitConfig, "pricing_info", {"audio": {"prisma-v3.0": 0.01}})
    result = await AsyncGnaniSTTBatchClient(api_key="unused").transcribe(
        [("clip.wav", b"data")], model="prisma-v3.0", progress=False
    )
    assert result.job.id == "job"
    (span,) = traces.get_finished_spans()
    assert span.attributes["gen_ai.usage.cost"] == pytest.approx(0.02)
    assert span.attributes["gen_ai.usage.cost.currency"] == "USD"
    assert span.attributes["gnani.batch.status"] == "COMPLETED"
    assert "signature" not in span.to_json()
    assert calls[-1][1].endswith("/files")


@pytest.mark.parametrize("mode", ["complete", "cancel", "sending"])
@pytest.mark.asyncio
async def test_realtime_counts_sent_pcm_and_ends_once(traces, monkeypatch, mode):
    import asyncio
    from unittest.mock import AsyncMock

    sending, resume = asyncio.Event(), asyncio.Event()

    class Socket:
        def __init__(self):
            self.messages = asyncio.Queue()
            self.messages.put_nowait(
                json.dumps({"type": "connected", "config": {"sample_rate": 16000}})
            )

        def __aiter__(self):
            return self

        async def __anext__(self):
            return await self.messages.get()

        async def send(self, _data):
            if mode == "sending":
                sending.set()
                await resume.wait()

        async def close(self):
            pass

    monkeypatch.setattr(
        "gnani.stt.client.websockets.connect", AsyncMock(return_value=Socket())
    )
    monkeypatch.setattr(OpenlitConfig, "pricing_info", {"audio": {"prisma-v3.0": 0.01}})
    client = stt.GnaniSTTStreamClient(api_key="unused", model="prisma-v3.0")
    async with client:
        assert not traces.get_finished_spans()
        if mode == "cancel":
            read = asyncio.create_task(anext(client.events()))
            await asyncio.sleep(0)
            read.cancel()
            with pytest.raises(asyncio.CancelledError):
                await read
            assert (
                traces.get_finished_spans()[0].attributes["error.type"]
                == "CancelledError"
            )
            return
        if mode == "sending":
            send = asyncio.create_task(client.send_audio(bytes(32000)))
            await sending.wait()
            await client.close()
            resume.set()
            await send
            (span,) = traces.get_finished_spans()
            assert "gen_ai.usage.cost" not in span.attributes
            return
        await client.send_audio(bytes(32000))
    await client.close()
    (span,) = traces.get_finished_spans()
    assert span.attributes["gen_ai.request.audio_duration"] == 1
    assert span.attributes["gen_ai.usage.cost"] == 0.01


def test_direct_instrumentation_honors_content_opt_out(monkeypatch):
    OpenlitConfig()
    monkeypatch.setattr(OpenlitConfig, "capture_message_content", True)
    provider = TracerProvider()
    exporter = InMemorySpanExporter()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    instrumentor = get_instrumentor_class("gnani")()
    instrumentor.instrument(tracer_provider=provider, capture_message_content=False)
    try:
        monkeypatch.setattr(
            "requests.post",
            lambda *a, **kw: Mock(
                status_code=200, json=lambda: {"transcript": "private"}
            ),
        )
        stt.GnaniSTTClient(api_key="unused").transcribe_bytes(b"clip")
        (span,) = exporter.get_finished_spans()
        assert "gen_ai.output.messages" not in span.attributes
    finally:
        instrumentor.uninstrument()


@pytest.mark.asyncio
async def test_async_job_keeps_client_endpoint(traces, monkeypatch):
    from gnani.stt import AsyncGnaniSTTBatchClient
    from gnani.stt.batch import GnaniSTTBatchClient

    monkeypatch.setattr(
        GnaniSTTBatchClient,
        "_json",
        lambda *a, **kw: {"job_id": "fake", "status": "CREATED"},
    )
    client = AsyncGnaniSTTBatchClient(
        api_key="unused", base_url="https://batch.invalid:8443"
    )
    job = await client.get_job("fake")
    await job.refresh()
    assert [
        (s.attributes["server.address"], s.attributes["server.port"])
        for s in traces.get_finished_spans()
    ] == [("batch.invalid", 8443), ("batch.invalid", 8443)]


def test_inference_event_inherits_custom_attributes_and_span(traces, monkeypatch):
    from opentelemetry import _logs
    from opentelemetry.trace import get_current_span

    events = []

    def emit(record=None, **kwargs):
        events.append(
            (
                record.attributes if record else kwargs["attributes"],
                get_current_span().get_span_context().span_id,
            )
        )

    monkeypatch.setattr(_logs, "get_logger", lambda *a, **kw: Mock(emit=emit))
    monkeypatch.setattr(OpenlitConfig, "custom_span_attributes", {"app.team": "voice"})
    monkeypatch.setattr(OpenlitConfig, "disable_events", False)
    monkeypatch.setattr(
        "requests.post",
        lambda *a, **kw: Mock(status_code=200, json=lambda: {"transcript": "hi"}),
    )
    stt.GnaniSTTClient(api_key="unused").transcribe_bytes(b"audio")
    (span,) = traces.get_finished_spans()
    assert len(events) == 1
    attrs, span_id = events[0]
    assert attrs["app.team"] == "voice"
    assert span_id == span.context.span_id


def test_timbre_returns_original_audio_and_prices_input(traces, monkeypatch):
    from gnani.tts import GnaniTTSClient

    monkeypatch.setattr(OpenlitConfig, "pricing_info", {"audio": {"timbre-v3.0": 1}})
    audio = b"private binary output"
    monkeypatch.setattr(
        "requests.post", lambda *a, **kw: Mock(status_code=200, content=audio)
    )
    text = "Hi 👋"
    assert (
        GnaniTTSClient(api_key="unused").synthesize(text, "Arko", model="timbre-v3.0")
        is audio
    )
    (span,) = traces.get_finished_spans()
    assert span.name == "text_to_speech timbre-v3.0"
    assert span.attributes["gen_ai.usage.cost"] == 0.004
    assert span.attributes["gen_ai.request.audio_voice"] == "Arko"
    assert "private" not in span.to_json()
    assert "Hi" not in span.to_json()


@pytest.mark.parametrize("finish", [True, False])
def test_timbre_sse_caller_controls_consumption(traces, monkeypatch, finish):
    from gnani.tts import GnaniTTSStreamClient

    response = Mock(status_code=200)
    response.iter_lines.return_value = iter(
        ['data: {"audio":"AQI="}', 'data: {"audio":"AwQ=","is_final":true}']
    )
    monkeypatch.setattr("requests.post", lambda *a, **kw: response)
    monkeypatch.setattr(OpenlitConfig, "pricing_info", {"audio": {"timbre-v2.5": 1}})
    stream = GnaniTTSStreamClient(api_key="dummy").synthesize_stream("Hi 👋")
    assert next(stream) == bytes([1, 2])
    assert not traces.get_finished_spans()
    if finish:
        assert list(stream) == [bytes([3, 4])]
    stream.close()
    (span,) = traces.get_finished_spans()
    assert span.attributes["gnani.transport"] == "sse"
    assert "gen_ai.usage.cost" not in span.attributes


@pytest.mark.asyncio
async def test_timbre_realtime_charges_on_completion(traces, monkeypatch):
    from unittest.mock import AsyncMock, MagicMock
    from gnani.tts import GnaniTTSRealtimeClient

    socket = MagicMock(send=AsyncMock(), close=AsyncMock())
    socket.__aiter__.return_value = [
        b"audio",
        '{"type":"complete","request_id":"test"}',
    ]
    monkeypatch.setattr(
        "gnani.tts.client.websockets.connect", AsyncMock(return_value=socket)
    )
    monkeypatch.setattr(OpenlitConfig, "pricing_info", {"audio": {"timbre-v2.5": 1}})
    client = GnaniTTSRealtimeClient(api_key="unused")
    stream = client.synthesize_events("test")
    assert (await anext(stream)).data == b"audio"
    assert (await anext(stream)).request_id == "test"
    await stream.aclose()
    socket.close.assert_awaited_once()
    (span,) = traces.get_finished_spans()
    assert span.attributes["gen_ai.response.id"] == "test"
    assert span.attributes["gen_ai.usage.cost"] == 0.004


@pytest.mark.asyncio
async def test_untraced_realtime_synthesis_closes_its_socket(traces, monkeypatch):
    from unittest.mock import AsyncMock, MagicMock
    from gnani.tts import GnaniTTSRealtimeClient, SpeakerEmbedding

    socket = MagicMock(send=AsyncMock(), close=AsyncMock())
    socket.__aiter__.return_value = [b"audio"]
    monkeypatch.setattr(
        "gnani.tts.client.websockets.connect", AsyncMock(return_value=socket)
    )
    stream = GnaniTTSRealtimeClient(api_key="unused").synthesize_events(
        "test", speaker_embedding=SpeakerEmbedding("placeholder", [1])
    )
    await anext(stream)
    await stream.aclose()
    socket.close.assert_awaited_once()
    assert not traces.get_finished_spans()
