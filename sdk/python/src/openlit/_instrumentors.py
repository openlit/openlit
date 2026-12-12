"""
OpenLIT Instrumentors
"""

import importlib

# Mapping of instrumentor names to their required Python packages
MODULE_NAME_MAP = {
    # OpenLIT AI/ML instrumentations
    "openai": "openai",
    "anthropic": "anthropic",
    "cohere": "cohere",
    "mistral": "mistralai",
    "bedrock": "boto3",
    "oci": "oci",
    "vertexai": "vertexai",
    "groq": "groq",
    "ollama": "ollama",
    "gpt4all": "gpt4all",
    "elevenlabs": "elevenlabs",
    "vllm": "vllm",
    "google-ai-studio": "google.genai",
    "azure-ai-inference": "azure.ai.inference",
    "langchain": "langchain_core",
    "langgraph": "langgraph",
    "llama_index": "llama_index",
    "haystack": "haystack",
    "mem0": "mem0",
    "chroma": "chromadb",
    "pinecone": "pinecone",
    "qdrant": "qdrant_client",
    "milvus": "pymilvus",
    "transformers": "transformers",
    "litellm": "litellm",
    "crewai": "crewai",
    "ag2": "ag2",
    "autogen": "autogen",
    "pyautogen": "pyautogen",
    "multion": "multion",
    "dynamiq": "dynamiq",
    "agno": "agno",
    "reka-api": "reka",
    "premai": "premai",
    "julep": "julep",
    "astra": "astrapy",
    "ai21": "ai21",
    "controlflow": "controlflow",
    "assemblyai": "assemblyai",
    "crawl4ai": "crawl4ai",
    "firecrawl": "firecrawl",
    "letta": "letta_client",
    "together": "together",
    "typesafe": "typesafe_sdk",
    "pydo": "pydo",
    "gradient": "gradient",
    "openai-agents": "agents",
    "pydantic_ai": "pydantic_ai",
    "sarvam": "sarvamai",
    "gnani": "gnani",
    "browser-use": "browser_use",
    "mcp": "mcp",
    "google-adk": "google.adk",
    "claude-agent-sdk": "claude_agent_sdk",
    "agent-framework": "agent_framework",
    "strands": "strands",
    "smolagents": "smolagents",
    # Database instrumentations
    "psycopg": "psycopg",
    "psycopg-pool": "psycopg_pool",
    # Official OpenTelemetry HTTP Framework instrumentations
    "asgi": "asgiref",
    "django": "django",
    "fastapi": "fastapi",
    "flask": "flask",
    "pyramid": "pyramid",
    "starlette": "starlette",
    "falcon": "falcon",
    "tornado": "tornado",
    # Official OpenTelemetry HTTP Client instrumentations
    "aiohttp-client": "aiohttp",
    "httpx": "httpx",
    "httpx2": "httpx2",
    "requests": "requests",
    "urllib": "urllib",
    "urllib3": "urllib3",
}

# Common aliases so users can pass intuitive names (e.g. "aiohttp") that
# differ from the canonical keys used in MODULE_NAME_MAP.  The canonical keys
# are not consistent about hyphens versus underscores, so every key whose
# separator can be written the other way is aliased in both directions.
INSTRUMENTOR_ALIASES = {
    "aiohttp": "aiohttp-client",
    "aiohttp_client": "aiohttp-client",
    "oci_genai": "oci",
    "oci-genai": "oci",
    "openai_agents": "openai-agents",
    "google_ai_studio": "google-ai-studio",
    "azure_ai_inference": "azure-ai-inference",
    "reka": "reka-api",
    "reka_api": "reka-api",
    "browser_use": "browser-use",
    "google_adk": "google-adk",
    "claude_agent_sdk": "claude-agent-sdk",
    "agent_framework": "agent-framework",
    "psycopg_pool": "psycopg-pool",
    "llamaindex": "llama_index",
    "llama-index": "llama_index",
    "pydantic-ai": "pydantic_ai",
    "http": "httpx",
    "digitalocean": "pydo",
    "digital_ocean": "pydo",
    "do_gradient": "gradient",
    "jev": "typesafe",
    "typesafe-ai": "typesafe",
    "typesafe_ai": "typesafe",
    "typesafe_sdk": "typesafe",
    "typesafe-sdk": "typesafe",
}


def normalize_instrumentor_name(name):
    """Normalize a user-provided instrumentor name for lookup.

    Lowercases the input for case-insensitive matching and resolves any
    configured alias from INSTRUMENTOR_ALIASES.  Returns the canonical key
    used in MODULE_NAME_MAP / INSTRUMENTOR_MAP.
    """
    if not isinstance(name, str):
        return name
    lowered = name.lower()
    return INSTRUMENTOR_ALIASES.get(lowered, lowered)


def normalize_instrumentor_names(names):
    """Normalize a list of user-provided instrumentor names.

    Single entry point for alias resolution + case folding so every code
    path (init kwarg, env var, config file, etc.) stays consistent.
    """
    if not names:
        return []
    return [normalize_instrumentor_name(n) for n in names]


# Dictionary mapping instrumentor names to their full module paths
INSTRUMENTOR_MAP = {
    # OpenLIT AI/ML instrumentations
    "openai": "openlit.instrumentation.openai.OpenAIInstrumentor",
    "anthropic": "openlit.instrumentation.anthropic.AnthropicInstrumentor",
    "cohere": "openlit.instrumentation.cohere.CohereInstrumentor",
    "mistral": "openlit.instrumentation.mistral.MistralInstrumentor",
    "bedrock": "openlit.instrumentation.bedrock.BedrockInstrumentor",
    "oci": "openlit.instrumentation.oci_genai.OCIGenAIInstrumentor",
    "vertexai": "openlit.instrumentation.vertexai.VertexAIInstrumentor",
    "groq": "openlit.instrumentation.groq.GroqInstrumentor",
    "ollama": "openlit.instrumentation.ollama.OllamaInstrumentor",
    "gpt4all": "openlit.instrumentation.gpt4all.GPT4AllInstrumentor",
    "elevenlabs": "openlit.instrumentation.elevenlabs.ElevenLabsInstrumentor",
    "vllm": "openlit.instrumentation.vllm.VLLMInstrumentor",
    "google-ai-studio": "openlit.instrumentation.google_ai_studio.GoogleAIStudioInstrumentor",
    "azure-ai-inference": "openlit.instrumentation.azure_ai_inference.AzureAIInferenceInstrumentor",
    "langchain": "openlit.instrumentation.langchain.LangChainInstrumentor",
    "langgraph": "openlit.instrumentation.langgraph.LangGraphInstrumentor",
    "llama_index": "openlit.instrumentation.llamaindex.LlamaIndexInstrumentor",
    "haystack": "openlit.instrumentation.haystack.HaystackInstrumentor",
    "mem0": "openlit.instrumentation.mem0.Mem0Instrumentor",
    "chroma": "openlit.instrumentation.chroma.ChromaInstrumentor",
    "pinecone": "openlit.instrumentation.pinecone.PineconeInstrumentor",
    "qdrant": "openlit.instrumentation.qdrant.QdrantInstrumentor",
    "milvus": "openlit.instrumentation.milvus.MilvusInstrumentor",
    "transformers": "openlit.instrumentation.transformers.TransformersInstrumentor",
    "litellm": "openlit.instrumentation.litellm.LiteLLMInstrumentor",
    "crewai": "openlit.instrumentation.crewai.CrewAIInstrumentor",
    "ag2": "openlit.instrumentation.ag2.AG2Instrumentor",
    "multion": "openlit.instrumentation.multion.MultiOnInstrumentor",
    "autogen": "openlit.instrumentation.ag2.AG2Instrumentor",
    "pyautogen": "openlit.instrumentation.ag2.AG2Instrumentor",
    "dynamiq": "openlit.instrumentation.dynamiq.DynamiqInstrumentor",
    "agno": "openlit.instrumentation.agno.AgnoInstrumentor",
    "reka-api": "openlit.instrumentation.reka.RekaInstrumentor",
    "premai": "openlit.instrumentation.premai.PremAIInstrumentor",
    "julep": "openlit.instrumentation.julep.JulepInstrumentor",
    "astra": "openlit.instrumentation.astra.AstraInstrumentor",
    "ai21": "openlit.instrumentation.ai21.AI21Instrumentor",
    "controlflow": "openlit.instrumentation.controlflow.ControlFlowInstrumentor",
    "assemblyai": "openlit.instrumentation.assemblyai.AssemblyAIInstrumentor",
    "crawl4ai": "openlit.instrumentation.crawl4ai.Crawl4AIInstrumentor",
    "firecrawl": "openlit.instrumentation.firecrawl.FireCrawlInstrumentor",
    "letta": "openlit.instrumentation.letta.LettaInstrumentor",
    "together": "openlit.instrumentation.together.TogetherInstrumentor",
    "typesafe": "openlit.instrumentation.typesafe.TypeSafeInstrumentor",
    "pydo": "openlit.instrumentation.pydo.PydoInstrumentor",
    "gradient": "openlit.instrumentation.gradient.GradientInstrumentor",
    "openai-agents": "openlit.instrumentation.openai_agents.OpenAIAgentsInstrumentor",
    "pydantic_ai": "openlit.instrumentation.pydantic_ai.PydanticAIInstrumentor",
    "sarvam": "openlit.instrumentation.sarvam.SarvamInstrumentor",
    "gnani": "openlit.instrumentation.gnani.GnaniInstrumentor",
    "browser-use": "openlit.instrumentation.browser_use.BrowserUseInstrumentor",
    "mcp": "openlit.instrumentation.mcp.MCPInstrumentor",
    "google-adk": "openlit.instrumentation.google_adk.GoogleADKInstrumentor",
    "claude-agent-sdk": "openlit.instrumentation.claude_agent_sdk.ClaudeAgentSDKInstrumentor",
    "agent-framework": "openlit.instrumentation.agent_framework.AgentFrameworkInstrumentor",
    "strands": "openlit.instrumentation.strands.StrandsInstrumentor",
    "smolagents": "openlit.instrumentation.smolagents.SmolAgentsInstrumentor",
    # Database instrumentations
    "psycopg": "openlit.instrumentation.psycopg.PsycopgInstrumentor",
    "psycopg-pool": "openlit.instrumentation.psycopg.PsycopgInstrumentor",
    # Official OpenTelemetry HTTP Framework instrumentations
    "asgi": "opentelemetry.instrumentation.asgi.AsgiInstrumentor",
    "django": "opentelemetry.instrumentation.django.DjangoInstrumentor",
    "fastapi": "opentelemetry.instrumentation.fastapi.FastAPIInstrumentor",
    "flask": "opentelemetry.instrumentation.flask.FlaskInstrumentor",
    "pyramid": "opentelemetry.instrumentation.pyramid.PyramidInstrumentor",
    "starlette": "opentelemetry.instrumentation.starlette.StarletteInstrumentor",
    "falcon": "opentelemetry.instrumentation.falcon.FalconInstrumentor",
    "tornado": "opentelemetry.instrumentation.tornado.TornadoInstrumentor",
    # Official OpenTelemetry HTTP Client instrumentations
    "aiohttp-client": "opentelemetry.instrumentation.aiohttp_client.AioHttpClientInstrumentor",
    "httpx": "opentelemetry.instrumentation.httpx.HTTPXClientInstrumentor",
    "httpx2": "opentelemetry.instrumentation.httpx.HTTPX2ClientInstrumentor",
    "requests": "opentelemetry.instrumentation.requests.RequestsInstrumentor",
    "urllib": "opentelemetry.instrumentation.urllib.URLLibInstrumentor",
    "urllib3": "opentelemetry.instrumentation.urllib3.URLLib3Instrumentor",
}


def get_instrumentor_class(name):
    """
    Get instrumentor class by name.

    Args:
        name (str): Name of the instrumentor

    Returns:
        class: Instrumentor class or None if not found
    """
    if name not in INSTRUMENTOR_MAP:
        return None

    module_path, class_name = INSTRUMENTOR_MAP[name].rsplit(".", 1)

    try:
        module = importlib.import_module(module_path)
        return getattr(module, class_name)
    except Exception:
        return None


def get_all_instrumentors():
    """
    Get all available instrumentor instances.

    Returns:
        dict: Dictionary of instrumentor instances
    """
    instances = {}

    for name in INSTRUMENTOR_MAP:
        instrumentor_class = get_instrumentor_class(name)
        if instrumentor_class:
            try:
                instances[name] = instrumentor_class()
            except Exception:
                pass  # Skip instrumentors that fail to instantiate

    return instances
