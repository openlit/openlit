"""Vertex AI's older Gemini classes, with their network client replaced."""

import warnings

import pytest

from openlit.instrumentation.vertexai import VertexAIInstrumentor

generative_models = pytest.importorskip("vertexai.generative_models")
gapic = pytest.importorskip("google.cloud.aiplatform_v1beta1.types")

Response = gapic.GenerateContentResponse
USAGE = {
    "prompt_token_count": 1000,
    "candidates_token_count": 60,
    "thoughts_token_count": 40,
    "cached_content_token_count": 400,
    "total_token_count": 1100,
}


def response(text, **fields):
    """Build one answer, or one piece of it."""
    candidate = {"index": 0, "content": {"role": "model", "parts": [{"text": text}]}}
    if fields:
        candidate["finish_reason"] = "STOP"
    return Response(
        candidates=[candidate], response_id="r1", model_version="priced-model", **fields
    )


class FakeClient:
    """Answers in place of Google's generated client."""

    error = None

    def generate_content(self, **_kwargs):
        """Answer whole."""
        if self.error:
            raise self.error
        return response("Sunny", usage_metadata=USAGE)

    def stream_generate_content(self, **_kwargs):
        """Answer in pieces."""
        return iter([response("Sun"), response("ny", usage_metadata=USAGE)])


class FakeAsyncClient:
    """The same for the async client."""

    async def generate_content(self, **_kwargs):
        """Answer whole."""
        return FakeClient().generate_content()

    async def stream_generate_content(self, **_kwargs):
        """Answer in pieces."""

        async def pieces():
            for piece in FakeClient().stream_generate_content():
                yield piece

        return pieces()


@pytest.fixture(name="model")
def fixture_model(telemetry, monkeypatch):
    """A real model that talks to the fake clients."""
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "p")
    instance = telemetry.instrument(VertexAIInstrumentor)
    assert len(instance._patched) == len(list(instance.patches))
    weather = generative_models.FunctionDeclaration(
        name="weather", description="Get it", parameters={"type": "object"}
    )
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        model = generative_models.GenerativeModel(
            "priced-model",
            generation_config={"temperature": 0.5, "max_output_tokens": 50},
            system_instruction="Be brief",
            tools=[generative_models.Tool(function_declarations=[weather])],
        )
    # Cached properties: setting them avoids looking for credentials.
    model.__dict__["_prediction_client"] = FakeClient()
    model.__dict__["_prediction_async_client"] = FakeAsyncClient()
    return model


def check(telemetry, count=1):
    """Check the spans of equal calls."""
    spans = telemetry.spans()
    assert len(spans) == count
    for span in spans:
        attributes = span.attributes
        assert span.name == "generate_content priced-model"
        assert attributes["gen_ai.provider.name"] == "gcp.vertex_ai"
        assert attributes["server.address"] == "us-central1-aiplatform.googleapis.com"
        assert attributes["gen_ai.request.temperature"] == 0.5
        assert attributes["gen_ai.request.max_tokens"] == 50
        assert attributes["gen_ai.response.id"] == "r1"
        assert attributes["gen_ai.response.finish_reasons"] == ("stop",)
        assert attributes["gen_ai.usage.input_tokens"] == 1000
        # Thoughts are billed as output.
        assert attributes["gen_ai.usage.output_tokens"] == 100
        assert attributes["gen_ai.usage.cache_read.input_tokens"] == 400
        assert "Paris" in str(attributes["gen_ai.input.messages"])
        (said,) = attributes["gen_ai.output.messages"]
        assert [part["content"] for part in said["parts"]] == ["Sunny"]
        assert "Be brief" in str(attributes["gen_ai.system_instructions"])
        assert "weather" in str(attributes["gen_ai.tool.definitions"])


@pytest.mark.parametrize("stream", [False, True])
def test_generate(model, telemetry, stream):
    """A call, whole or streamed."""
    result = model.generate_content("Weather in Paris?", stream=stream)
    if stream:
        assert not telemetry.spans()
        assert len(list(result)) == 2
    check(telemetry)


@pytest.mark.parametrize("stream", [False, True])
async def test_async_generate(model, telemetry, stream):
    """The same with ``await``."""
    result = await model.generate_content_async("Weather in Paris?", stream=stream)
    if stream:
        assert len([piece async for piece in result]) == 2
    check(telemetry)


async def test_chat_session(model, telemetry):
    """A chat session makes one span per message, however it is sent."""
    model.start_chat().send_message("Weather in Paris?")
    list(model.start_chat().send_message("Weather in Paris?", stream=True))
    await model.start_chat().send_message_async("Weather in Paris?")
    async for _ in await model.start_chat().send_message_async(
        "Weather in Paris?", stream=True
    ):
        pass
    check(telemetry, 4)


def test_parts(model, telemetry):
    """Images, tool calls and tool results are told apart."""
    part, content = generative_models.Part, generative_models.Content
    call = part.from_dict({"function_call": {"name": "weather", "args": {"a": [1]}}})
    model.generate_content(
        [
            content(
                role="user",
                parts=[
                    part.from_text("Look"),
                    part.from_uri("gs://b/a.png", mime_type="image/png"),
                    part.from_data(b"raw", mime_type="image/png"),
                ],
            ),
            content(role="model", parts=[call]),
            content(
                role="user",
                parts=[part.from_function_response("weather", {"degrees": 21})],
            ),
        ]
    )
    (span,) = telemetry.spans()
    asked = span.attributes["gen_ai.input.messages"]
    assert [message["role"] for message in asked] == ["user", "assistant", "user"]
    kinds = [part["type"] for message in asked for part in message["parts"]]
    assert kinds == ["text", "uri", "blob", "tool_call", "tool_call_response"]


def test_error(model, telemetry, monkeypatch):
    """A failed call is marked as an error and still raises."""
    monkeypatch.setattr(FakeClient, "error", ValueError("bad request"))
    with pytest.raises(ValueError, match="bad request"):
        model.generate_content("Weather in Paris?")
    (span,) = telemetry.spans()
    assert span.attributes["error.type"] == "ValueError"


def test_settings_as_an_object(model, telemetry):
    """The library's own class for them is read like a dict."""
    model._generation_config = None
    config = generative_models.GenerationConfig(temperature=0.5, max_output_tokens=50)
    model.generate_content("Weather in Paris?", generation_config=config)
    check(telemetry)
