"""Google Gen AI images and video, against a local server."""

import pytest

from openlit.instrumentation.google_genai import GoogleGenAIExtrasInstrumentor

genai = pytest.importorskip("google.genai")


@pytest.fixture(name="client")
def _client(telemetry, server):
    telemetry.instrument(GoogleGenAIExtrasInstrumentor)
    return genai.Client(api_key="test", http_options={"base_url": server.url})


def test_images(client, telemetry, server):  # pylint: disable=unused-argument
    """An image model is recorded with what it was asked for."""
    # The Gemini API no longer has a method of its own for images.
    client = genai.Client(
        vertexai=True, api_key="test", http_options={"base_url": server.url}
    )
    server.reply = lambda path, body: {"predictions": [{"bytesBase64Encoded": "AAAA"}]}
    client.models.generate_images(model="imagen-4", prompt="a cat")
    (span,) = telemetry.spans()
    attributes = span.attributes
    assert span.name == "generate_content imagen-4"
    assert attributes["gen_ai.provider.name"] == "gcp.vertex_ai"
    assert attributes["gen_ai.output.type"] == "image"
    assert attributes["gen_ai.input.messages"][0]["parts"][0]["content"] == "a cat"


async def test_videos(client, telemetry, server):
    """Video is recorded when it is asked for. It is ready much later."""
    server.reply = lambda path, body: {"name": "operations/1"}
    client.models.generate_videos(model="veo-3", prompt="a cat")
    await client.aio.models.generate_videos(model="veo-3", prompt="a cat")
    spans = telemetry.spans()
    assert [span.name for span in spans] == ["generate_content veo-3"] * 2
    assert {span.attributes["gen_ai.output.type"] for span in spans} == {"video"}
