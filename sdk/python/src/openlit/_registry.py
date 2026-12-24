"""Every instrumentation OpenLIT turns on, and the library each one needs.

Upstream OpenTelemetry instrumentations come first. Ours fill the gaps.
"""

import logging
import sys
import threading
from importlib import import_module
from importlib.util import find_spec
from typing import Any, NamedTuple

from wrapt import register_post_import_hook

logger = logging.getLogger(__name__)


class Entry(NamedTuple):
    """Where an instrumentor lives, and the module whose import turns it on.

    ``extras`` adds our instrumentor for what the upstream one leaves undone.
    """

    library: str
    instrumentor: str
    extras: str | None = None


_OTEL = "opentelemetry.instrumentation"
_GENAI = f"{_OTEL}.genai"
_OURS = "openlit.instrumentation"

REGISTRY: dict[str, Entry] = {
    # GenAI, from OpenTelemetry.
    "agno": Entry("agno", f"{_GENAI}.agno:AgnoInstrumentor"),
    "anthropic": Entry(
        "anthropic",
        f"{_GENAI}.anthropic:AnthropicInstrumentor",
        f"{_OURS}.anthropic:AnthropicSpansInstrumentor",
    ),
    "bedrock": Entry("botocore", f"{_GENAI}.bedrock:BedrockInstrumentor"),
    "dspy": Entry("dspy", f"{_GENAI}.dspy:DSPyInstrumentor"),
    "google-genai": Entry(
        "google.genai",
        f"{_OTEL}.google_genai:GoogleGenAiSdkInstrumentor",
        f"{_OURS}.google_genai:GoogleGenAIExtrasInstrumentor",
    ),
    "langchain": Entry("langchain_core", f"{_GENAI}.langchain:LangChainInstrumentor"),
    "llama-index": Entry(
        "llama_index.core", f"{_GENAI}.llama_index:LlamaIndexInstrumentor"
    ),
    "ollama": Entry(
        "ollama",
        f"{_GENAI}.ollama:OllamaInstrumentor",
        f"{_OURS}.ollama:OllamaExtrasInstrumentor",
    ),
    "openai": Entry(
        "openai",
        f"{_GENAI}.openai:OpenAIInstrumentor",
        f"{_OURS}.openai:OpenAIExtrasInstrumentor",
    ),
    "openai-agents": Entry(
        "agents", f"{_GENAI}.openai_agents:OpenAIAgentsInstrumentor"
    ),
    "portkey": Entry("portkey_ai", f"{_GENAI}.portkey:PortkeyInstrumentor"),
    "qwen-agent": Entry("qwen_agent", f"{_GENAI}.qwen_agent:QwenAgentInstrumentor"),
    "qwenpaw": Entry("qwenpaw", f"{_GENAI}.qwenpaw:QwenPawInstrumentor"),
    "smolagents": Entry("smolagents", f"{_GENAI}.smolagents:SmolagentsInstrumentor"),
    # GenAI, ours.
    "ag2": Entry("ag2", f"{_OURS}.ag2:AG2Instrumentor"),
    "agent-framework": Entry(
        "agent_framework", f"{_OURS}.agent_framework:AgentFrameworkInstrumentor"
    ),
    "ai21": Entry("ai21", f"{_OURS}.ai21:AI21Instrumentor"),
    "assemblyai": Entry("assemblyai", f"{_OURS}.assemblyai:AssemblyAIInstrumentor"),
    "azure-ai-inference": Entry(
        "azure.ai.inference", f"{_OURS}.azure_ai_inference:AzureAIInferenceInstrumentor"
    ),
    "browser-use": Entry("browser_use", f"{_OURS}.browser_use:BrowserUseInstrumentor"),
    "claude-agent-sdk": Entry(
        "claude_agent_sdk", f"{_OURS}.claude_agent_sdk:ClaudeAgentSDKInstrumentor"
    ),
    "cohere": Entry("cohere", f"{_OURS}.cohere:CohereInstrumentor"),
    "crawl4ai": Entry("crawl4ai", f"{_OURS}.crawl4ai:Crawl4AIInstrumentor"),
    "crewai": Entry("crewai", f"{_OURS}.crewai:CrewAIInstrumentor"),
    "dynamiq": Entry("dynamiq", f"{_OURS}.dynamiq:DynamiqInstrumentor"),
    "elevenlabs": Entry("elevenlabs", f"{_OURS}.elevenlabs:ElevenLabsInstrumentor"),
    "firecrawl": Entry("firecrawl", f"{_OURS}.firecrawl:FirecrawlInstrumentor"),
    "gpt4all": Entry("gpt4all", f"{_OURS}.gpt4all:GPT4AllInstrumentor"),
    "gradient": Entry("gradient", f"{_OURS}.gradient:GradientInstrumentor"),
    "groq": Entry("groq", f"{_OURS}.groq:GroqInstrumentor"),
    "haystack": Entry("haystack", f"{_OURS}.haystack:HaystackInstrumentor"),
    "huggingface": Entry(
        "huggingface_hub", f"{_OURS}.huggingface:HuggingFaceInstrumentor"
    ),
    "julep": Entry("julep", f"{_OURS}.julep:JulepInstrumentor"),
    "letta": Entry("letta_client", f"{_OURS}.letta:LettaInstrumentor"),
    "litellm": Entry("litellm", f"{_OURS}.litellm:LiteLLMInstrumentor"),
    "mcp": Entry("mcp", f"{_OURS}.mcp:MCPInstrumentor"),
    "mem0": Entry("mem0", f"{_OURS}.mem0:Mem0Instrumentor"),
    "mistral": Entry("mistralai.client", f"{_OURS}.mistral:MistralInstrumentor"),
    "multion": Entry("multion", f"{_OURS}.multion:MultiOnInstrumentor"),
    "oci": Entry(
        "oci.generative_ai_inference", f"{_OURS}.oci_genai:OCIGenAIInstrumentor"
    ),
    "premai": Entry("premai", f"{_OURS}.premai:PremAIInstrumentor"),
    "pydantic-ai": Entry("pydantic_ai", f"{_OURS}.pydantic_ai:PydanticAIInstrumentor"),
    "pydo": Entry("pydo", f"{_OURS}.pydo:PydoInstrumentor"),
    "reka": Entry("reka", f"{_OURS}.reka:RekaInstrumentor"),
    "replicate": Entry("replicate", f"{_OURS}.replicate:ReplicateInstrumentor"),
    "sarvam": Entry("sarvamai", f"{_OURS}.sarvam:SarvamInstrumentor"),
    "strands": Entry("strands", f"{_OURS}.strands:StrandsInstrumentor"),
    "together": Entry("together", f"{_OURS}.together:TogetherInstrumentor"),
    "transformers": Entry(
        "transformers", f"{_OURS}.transformers:TransformersInstrumentor"
    ),
    "typesafe": Entry("typesafe_sdk", f"{_OURS}.typesafe:TypeSafeInstrumentor"),
    "vertexai": Entry(
        "vertexai.generative_models", f"{_OURS}.vertexai:VertexAIInstrumentor"
    ),
    "vllm": Entry("vllm.entrypoints.llm", f"{_OURS}.vllm:VLLMInstrumentor"),
    # Databases, from OpenTelemetry.
    "psycopg": Entry("psycopg", f"{_OTEL}.psycopg:PsycopgInstrumentor"),
    # Vector databases, ours.
    "chroma": Entry("chromadb", f"{_OURS}.chroma:ChromaInstrumentor"),
    "pinecone": Entry("pinecone", f"{_OURS}.pinecone:PineconeInstrumentor"),
    "qdrant": Entry("qdrant_client", f"{_OURS}.qdrant:QdrantInstrumentor"),
    "milvus": Entry("pymilvus", f"{_OURS}.milvus:MilvusInstrumentor"),
    "astra": Entry("astrapy", f"{_OURS}.astra:AstraInstrumentor"),
    # Web frameworks and HTTP clients, from OpenTelemetry.
    "aiohttp-client": Entry(
        "aiohttp", f"{_OTEL}.aiohttp_client:AioHttpClientInstrumentor"
    ),
    "django": Entry("django", f"{_OTEL}.django:DjangoInstrumentor"),
    "falcon": Entry("falcon", f"{_OTEL}.falcon:FalconInstrumentor"),
    "fastapi": Entry("fastapi", f"{_OTEL}.fastapi:FastAPIInstrumentor"),
    "flask": Entry("flask", f"{_OTEL}.flask:FlaskInstrumentor"),
    "httpx": Entry("httpx", f"{_OTEL}.httpx:HTTPXClientInstrumentor"),
    "httpx2": Entry("httpx2", f"{_OTEL}.httpx:HTTPX2ClientInstrumentor"),
    "pyramid": Entry("pyramid", f"{_OTEL}.pyramid:PyramidInstrumentor"),
    "requests": Entry("requests", f"{_OTEL}.requests:RequestsInstrumentor"),
    "starlette": Entry("starlette", f"{_OTEL}.starlette:StarletteInstrumentor"),
    "tornado": Entry("tornado", f"{_OTEL}.tornado:TornadoInstrumentor"),
    "urllib": Entry("urllib.request", f"{_OTEL}.urllib:URLLibInstrumentor"),
    "urllib3": Entry("urllib3", f"{_OTEL}.urllib3:URLLib3Instrumentor"),
    # Keeps work handed to a thread in the trace that started it.
    "threading": Entry("threading", f"{_OTEL}.threading:ThreadingInstrumentor"),
}

_ALIASES = {
    "aiohttp": "aiohttp-client",
    "autogen": "ag2",
    "boto3": "bedrock",
    "chromadb": "chroma",
    "digital-ocean": "pydo",
    "digitalocean": "pydo",
    "do-gradient": "gradient",
    "google-ai-studio": "google-genai",
    "http": "httpx",
    "jev": "typesafe",
    "huggingface-hub": "huggingface",
    "langgraph": "langchain",
    "llamaindex": "llama-index",
    "oci-genai": "oci",
    "psycopg-pool": "psycopg",
    "pyautogen": "ag2",
    "reka-api": "reka",
    "typesafe-ai": "typesafe",
    "typesafe-sdk": "typesafe",
}


def canonical_name(name: str) -> str:
    """Accept any case, hyphens or underscores, and the usual other names."""
    name = name.strip().lower().replace("_", "-")
    return _ALIASES.get(name, name)


def instrument(disabled: set[str], options: dict[str, Any]) -> None:
    """Turn on every instrumentation whose library is, or will be, imported.

    A library that is installed but not imported yet is instrumented when the
    app imports it, so ``init()`` never pays for libraries the app does not use.
    """
    for name, entry in REGISTRY.items():
        if name in disabled:
            continue
        if entry.library in sys.modules:
            _activate(name, entry, options)
        elif _installed(entry.library):
            register_post_import_hook(_hook(name, entry, options), entry.library)


def _hook(name: str, entry: Entry, options: dict[str, Any]):
    return lambda _module: _activate(name, entry, options)


def _installed(library: str) -> bool:
    # Checking only the top-level package avoids importing it.
    try:
        return find_spec(library.partition(".")[0]) is not None
    except (ImportError, ValueError):
        return False


_loading = threading.local()


def _activate(name: str, entry: Entry, options: dict[str, Any]) -> None:
    # Loading an instrumentation can import another library we wait for, such as
    # httpx from httpx2's. Its turn comes once this one has finished loading.
    if (waiting := getattr(_loading, "waiting", None)) is not None:
        waiting.append((name, entry))
        return
    _loading.waiting = waiting = [(name, entry)]
    try:
        while waiting:
            name, entry = waiting.pop(0)
            for path in filter(None, (entry.instrumentor, entry.extras)):
                module, _, attribute = path.partition(":")
                try:
                    getattr(import_module(module), attribute)().instrument(**options)
                except Exception:  # pylint: disable=broad-except
                    logger.warning("Could not instrument %s", name, exc_info=True)
    finally:
        _loading.waiting = None
