<div align="center">
<img src="https://github.com/openlit/.github/blob/main/profile/assets/wide-logo-no-bg.png?raw=true" alt="OpenLIT Logo" width="30%">
<h3>OpenTelemetry-native SDK for</h3>
<h1>OpenLIT — the open-source agent harness engineering platform</h1>

**[Documentation](https://docs.openlit.io/) | [Quickstart](#-getting-started-with-llm-observability) | [Roadmap](#️-roadmap) | [Feature Request](https://github.com/openlit/openlit/issues/new?assignees=&labels=%3Araised_hand%3A+Up+for+Grabs%2C+%3Arocket%3A+Feature&projects=&template=feature-request.md&title=%5BFeat%5D%3A) | [Report a Bug](https://github.com/openlit/openlit/issues/new?assignees=&labels=%3Abug%3A+Bug%2C+%3Araised_hand%3A+Up+for+Grabs&projects=&template=bug.md&title=%5BBug%5D%3A)** 

[![OpenLIT](https://img.shields.io/badge/OpenLIT-orange)](https://github.com/openlit/openlit)
[![License](https://img.shields.io/github/license/openlit/openlit?label=License&logo=github&color=f80&logoColor=white)](https://github.com/openlit/openlit/blob/main/LICENSE)
[![Downloads](https://static.pepy.tech/badge/openlit/month)](https://pepy.tech/project/openlit)
[![GitHub Last Commit](https://img.shields.io/github/last-commit/openlit/openlit)](https://github.com/openlit/openlit/pulse)
[![GitHub Contributors](https://img.shields.io/github/contributors/openlit/openlit)](https://github.com/openlit/openlit/graphs/contributors)

[![Slack](https://img.shields.io/badge/Slack-4A154B?logo=slack&logoColor=white)](https://join.slack.com/t/openlit/shared_invite/zt-2etnfttwg-TjP_7BZXfYg84oAukY8QRQ)
[![X](https://img.shields.io/badge/follow-%40openlit__io-1DA1F2?logo=x&style=social)](https://twitter.com/openlit_io)

![OpenLIT Connections Banner](https://github.com/openlit/.github/blob/main/profile/assets/openlit-integrations-banner.png?raw=true)


</div>

OpenLIT is the open-source agent harness engineering platform. This Python SDK is the OpenTelemetry-native auto-instrumentation library for tracing, evaluating, and guarding LLMs, agents, vector databases, and GPUs — with one line of code. Send traces and metrics to OpenLIT or to existing tools like Grafana, Datadog, and New Relic.

The SDK follows and maintains the [OpenTelemetry GenAI Semantic Conventions](https://github.com/open-telemetry/semantic-conventions/tree/main/docs/gen-ai) with the OpenTelemetry community.

## ⚡ Features

- 🔎 **Auto Instrumentation**: Works with 50+ LLM providers, Agents, Vector databases, and GPUs with just one line of code.
- 🔭 **OpenTelemetry-Native Observability SDKs**: Vendor-neutral SDKs that can send traces and metrics to your existing observability tool like Prometheus and Jaeger.
- 💲 **Cost Tracking for Custom and Fine-Tuned Models**: Pass custom pricing files for accurate budgeting of custom and fine-tuned models.
- 🚀 **Support for OpenLIT Features**: Includes support for prompt management and secrets management features available in OpenLIT.

## Auto Instrumentation Capabilities

[Gnani AI](https://docs.openlit.io/latest/sdk/integrations/gnani) supports Prisma transcription (REST, WebSocket, batch) and Timbre synthesis (REST, SSE, WebSocket), plus Evon chat completions through the OpenAI client.

| LLMs                                                                      | Vector DBs                                   | Frameworks                                      | GPUs          |
|--------------------------------------------------------------------------|----------------------------------------------|-------------------------------------------------|---------------|
| [✅ OpenAI](https://docs.openlit.io/latest/sdk/integrations/openai)                      | [✅ ChromaDB](https://docs.openlit.io/latest/sdk/integrations/chromadb)       | [✅ Langchain](https://docs.openlit.io/latest/sdk/integrations/langchain)      | [✅ NVIDIA](https://docs.openlit.io/latest/sdk/integrations/nvidia-gpu) |
| [✅ Ollama](https://docs.openlit.io/latest/sdk/integrations/ollama)                      | [✅ Pinecone](https://docs.openlit.io/latest/sdk/integrations/pinecone)       | [✅ LiteLLM](https://docs.openlit.io/latest/sdk/integrations/litellm)          | [✅ AMD](https://docs.openlit.io/latest/sdk/integrations/amd-gpu)      |
| [✅ Anthropic](https://docs.openlit.io/latest/sdk/integrations/anthropic)                | [✅ Qdrant](https://docs.openlit.io/latest/sdk/integrations/qdrant)           | [✅ LlamaIndex](https://docs.openlit.io/latest/sdk/integrations/llama-index)   |               |
| [✅ GPT4All](https://docs.openlit.io/latest/sdk/integrations/gpt4all)                    | [✅ Milvus](https://docs.openlit.io/latest/sdk/integrations/milvus)           | [✅ Haystack](https://docs.openlit.io/latest/sdk/integrations/haystack)        |               |
| [✅ Cohere](https://docs.openlit.io/latest/sdk/integrations/cohere)                      | [✅ AstraDB](https://docs.openlit.io/latest/sdk/integrations/astradb)         | [✅ EmbedChain](https://docs.openlit.io/latest/sdk/integrations/overview)    |               |
| [✅ Mistral](https://docs.openlit.io/latest/sdk/integrations/mistral)                    |                                                                          | [✅ Guardrails](https://docs.openlit.io/latest/sdk/integrations/guardrails)    |               |
| [✅ Azure OpenAI](https://docs.openlit.io/latest/sdk/integrations/azure-openai)          |                                                                          | [✅ CrewAI](https://docs.openlit.io/latest/sdk/integrations/crewai)            |               |
| [✅ Azure AI Inference](https://docs.openlit.io/latest/sdk/integrations/azure-ai-inference) |                                                                          | [✅ DSPy](https://docs.openlit.io/latest/sdk/integrations/dspy)                |               |
| [✅ GitHub AI Models](https://docs.openlit.io/latest/sdk/integrations/github-models)  |                                                                          | [✅ AG2](https://docs.openlit.io/latest/sdk/integrations/ag2)                  |               |
| [✅ HuggingFace Transformers](https://docs.openlit.io/latest/sdk/integrations/huggingface) |                                                                          | [✅ Dynamiq](https://docs.openlit.io/latest/sdk/integrations/dynamiq)          |               |
| [✅ Amazon Bedrock](https://docs.openlit.io/latest/sdk/integrations/bedrock)             |                                                                          | [✅ Phidata](https://docs.openlit.io/latest/sdk/integrations/phidata)          |               |
| [✅ AI21](https://docs.openlit.io/latest/sdk/integrations/ai21)                          |                                                                          | [✅ mem0](https://docs.openlit.io/latest/sdk/integrations/mem0)                |               |
| [✅ Vertex AI](https://docs.openlit.io/latest/sdk/integrations/vertexai)                 |                                                                          | [✅ MultiOn](https://docs.openlit.io/latest/sdk/integrations/multion)          |               |
| [✅ Groq](https://docs.openlit.io/latest/sdk/integrations/groq)                          |                                                                          | [✅ Julep AI](https://docs.openlit.io/latest/sdk/integrations/julep-ai)        |               |
| [✅ ElevenLabs](https://docs.openlit.io/latest/sdk/integrations/elevenlabs)              |                                                                          | [✅ ControlFlow](https://docs.openlit.io/latest/sdk/integrations/controlflow)  |               |
| [✅ vLLM](https://docs.openlit.io/latest/sdk/integrations/vllm)                          |                                                                          | [✅ Crawl4AI](https://docs.openlit.io/latest/sdk/integrations/crawl4ai)        |               |
| [✅ OLA Krutrim](https://docs.openlit.io/latest/sdk/integrations/krutrim)                |                                                                          | [✅ FireCrawl](https://docs.openlit.io/latest/sdk/integrations/firecrawl)      |               |
| [✅ Google AI Studio](https://docs.openlit.io/latest/sdk/integrations/google-ai-studio)  |                                                                          | [✅ Letta](https://docs.openlit.io/latest/sdk/integrations/letta)              |               |
| [✅ NVIDIA NIM](https://docs.openlit.io/latest/sdk/integrations/nvidia-nim)              |                                                                          | [✅ SwarmZero](https://docs.openlit.io/latest/sdk/integrations/swarmzero)      |               |
| [✅ Titan ML](https://docs.openlit.io/latest/sdk/integrations/titan-ml)                  |                                                                          |                                                |               |
| [✅ Reka AI](https://docs.openlit.io/latest/sdk/integrations/reka)                       |                                                                          |                                                |               |
| [✅ xAI](https://docs.openlit.io/latest/sdk/integrations/xai)                            |                                                                          |                                                |               |
| [✅ Prem AI](https://docs.openlit.io/latest/sdk/integrations/premai)                     |                                                                          |                                                |               |
| [✅ Assembly AI](https://docs.openlit.io/latest/sdk/integrations/assemblyai)             |                                                                          |                                                |               |
| [✅ Together](https://docs.openlit.io/latest/sdk/integrations/together)                  |                                                                          |                                                |               |
| [✅ TypeSafe Jev](https://docs.openlit.io/latest/sdk/integrations/typesafe)            |                                                                          |                                                |               |
| [✅ DeepSeek](https://docs.openlit.io/latest/sdk/integrations/deepseek)                                                                     |                                                                          |                                                |               |
| [✅ DigitalOcean (pydo)](https://docs.openlit.io/latest/sdk/integrations/digitalocean)                                                  |                                                                          |                                                |               |
| [✅ DigitalOcean Gradient](https://docs.openlit.io/latest/sdk/integrations/digitalocean-gradient)                                       |                                                                          |                                                |               |

For Qdrant, positional and keyword calls to operations such as `upsert` and
`query_points` record the same collection name and request attributes for both
synchronous and asynchronous clients.

## Supported Destinations

- [✅ OpenTelemetry Collector](https://docs.openlit.io/latest/sdk/destinations/otelcol)
- [✅ Prometheus + Tempo](https://docs.openlit.io/latest/sdk/destinations/prometheus-tempo)
- [✅ Prometheus + Jaeger](https://docs.openlit.io/latest/sdk/destinations/prometheus-jaeger)
- [✅ Grafana Cloud](https://docs.openlit.io/latest/sdk/destinations/grafanacloud)
- [✅ New Relic](https://docs.openlit.io/latest/sdk/destinations/new-relic)
- [✅ Elastic](https://docs.openlit.io/latest/sdk/destinations/elastic)
- [✅ Middleware.io](https://docs.openlit.io/latest/sdk/destinations/middleware)
- [✅ HyperDX](https://docs.openlit.io/latest/sdk/destinations/hyperdx)
- [✅ DataDog](https://docs.openlit.io/latest/sdk/destinations/datadog)
- [✅ SigNoz](https://docs.openlit.io/latest/sdk/destinations/signoz)
- [✅ OneUptime](https://docs.openlit.io/latest/sdk/destinations/oneuptime)
- [✅ Dynatrace](https://docs.openlit.io/latest/sdk/destinations/dynatrace)
- [✅ OpenObserve](https://docs.openlit.io/latest/sdk/destinations/openobserve)
- [✅ Highlight.io](https://docs.openlit.io/latest/sdk/destinations/highlight)
- [✅ SigLens](https://docs.openlit.io/latest/sdk/destinations/siglens)
- [✅ Oodle](https://docs.openlit.io/latest/sdk/destinations/oodle)

## 💿 Installation

```bash
pip install openlit
```

## 🚀 Getting Started with LLM Observability

### Step 1: Install OpenLIT SDK

Open your command line or terminal and run:

```bash
pip install openlit
```

### Step 2: Initialize OpenLIT in your Application
Integrate OpenLIT into your AI applications by adding the following lines to your code.

```python
import openlit

openlit.init()
```

Configure the telemetry data destination as follows:

| Purpose                                   | Parameter/Environment Variable                   | For Sending to OpenLIT         |
|-------------------------------------------|--------------------------------------------------|--------------------------------|
| Send data to an HTTP OTLP endpoint        | `otlp_endpoint` or `OTEL_EXPORTER_OTLP_ENDPOINT` | `"http://127.0.0.1:4318"`     |
| Authenticate telemetry backends           | `otlp_headers` or `OTEL_EXPORTER_OTLP_HEADERS`   | Not required by default       |

> 💡 Info: If the `otlp_endpoint` or `OTEL_EXPORTER_OTLP_ENDPOINT` is not provided, the OpenLIT SDK will output traces directly to your console, which is recommended during the development phase.

#### Example

---

<details>
  <summary>Initialize using Function Arguments</summary>
  
  ---

  Add the following two lines to your application code:
  
  ```python
  import openlit
  
  openlit.init(
    otlp_endpoint="YOUR_OTEL_ENDPOINT", 
    otlp_headers ="YOUR_OTEL_ENDPOINT_AUTH"
  )
  ```

</details>

---

<details>

  <summary>Initialize using Environment Variables</summary>

  ---

  Add the following two lines to your application code:

  ```python
  import openlit

  openlit.init()
  ```
  
  Then, configure the your OTLP endpoint using environment variable:

  ```env
  export OTEL_EXPORTER_OTLP_ENDPOINT = "YOUR_OTEL_ENDPOINT"
  export OTEL_EXPORTER_OTLP_HEADERS = "YOUR_OTEL_ENDPOINT_AUTH"
  ```
</details>

---

### Step 3: Visualize and Optimize!
Now that your LLM observability data is being collected and sent to configured OpenTelemetry destination, the next step is to visualize and analyze this data. This will help you understand your LLM application's performance and behavior and identify where it can be improved.

If you want to use OpenLIT's Observability Dashboard to monitor LLM usage—like cost, tokens, and user interactions—please check out our [Quickstart Guide](https://docs.openlit.io/latest/openlit/quickstart-ai-observability).

If you're sending metrics and traces to other observability tools, take a look at our [Connections Guide](https://docs.openlit.io/latest/sdk/destinations/overview) to start using a pre-built dashboard we have created for these tools.

![](https://github.com/openlit/.github/blob/main/profile/assets/openlit-client-1.png?raw=true)


## Configuration

### Observability - `openlit.init()`

Below is a detailed overview of the configuration options available, allowing you to adjust OpenLIT's behavior and functionality to align with your specific observability needs:


| Argument                | Description                                                                                   | Default Value  | Required |
|-------------------------|-----------------------------------------------------------------------------------------------|----------------|----------|
| `environment`           | The deployment environment of the application.                                                | `"default"`    |    Yes   |
| `application_name`      | Identifies the name of your application.                                                      | `"default"`    |    Yes   |
| `otlp_endpoint`         | Specifies the OTLP endpoint for transmitting telemetry data.                                  | `None`         |    No    |
| `otlp_headers`          | Defines headers for the OTLP exporter, useful for backends requiring authentication.          | `None`         |    No    |
| `disable_batch`         | A flag to disable batch span processing, favoring immediate dispatch.                         | `False`        |    No    |
| `capture_message_content`         | Enables tracing of content for deeper insights.                                               | `True`         |    No    |
| `disabled_instrumentors`| List of instrumentors to disable. | `None` |    No    |
| `disable_metrics`       | If set, disables the collection of metrics.                                                   | `False`        |    No    |
| `pricing_json`          | URL or file path of the pricing JSON file. Chat models it does not list cost 0, unless you install the optional offline fallback with `pip install "openlit[pricing]"`. | `https://github.com/openlit/openlit/blob/main/assets/pricing.json`        |    No    |
| `collect_gpu_stats`          | Flag to enable or disable GPU metrics collection.                                         | `False`        |    No    |
| `custom_metrics_attributes`  | Custom key-value attributes applied to every metric recording. Useful for grouping metrics by custom tags (e.g., client ID, team, project). | `None` |    No    |

With `capture_message_content` enabled, OpenAI Chat Completions input spans include assistant function calls from the conversation history. Match each call to its tool reply by ID, including when replies arrive in a different order.

OpenLIT does not accept `tracer` / `meter` arguments. If your application already configures an OpenTelemetry SDK `TracerProvider` or `MeterProvider` globally, `openlit.init()` detects and reuses it.

### OpenLIT Prompt Hub - `openlit.get_prompt()`

Below are the parameters for use with the SDK for OpenLIT Prompt Hub for prompt management:

| Parameter         | Description                                                                                                                        |
|-------------------|------------------------------------------------------------------------------------------------------------------------------------|
| `url`             | Sets the OpenLIT URL. Defaults to the `OPENLIT_URL` environment variable.                                                          |
| `api_key`         | Sets the OpenLIT API Key. Can also be provided via the `OPENLIT_API_KEY` environment variable.                                     |
| `name`            | Sets the name to fetch a unique prompt. Use this or `prompt_id`.                                                                    |
| `prompt_id`       | Sets the ID to fetch a unique prompt. Use this or `name`. Optional                                                                 |
| `version`         | Selects the prompt version to retrieve. Optional                                                                                  |
| `should_compile`       | Boolean value that compiles the prompt using the provided variables. Optional                                                      |
| `variables`       | Sets the variables for prompt compilation. Optional                                                                                |
| `meta_properties` | Sets the meta-properties for storing in the prompt's access history metadata. Optional                                             |

Use `should_compile=True` to substitute variables; `version` selects the version to fetch. With `OPENLIT_URL` and `OPENLIT_API_KEY` configured, retrieve version `1.0.0` of an existing `greeting` prompt and fill its `name` variable:

```python
import openlit

prompt = openlit.get_prompt(
    name="greeting",
    version="1.0.0",
    should_compile=True,
    variables={"name": "Ada"},
)
```

### OpenLIT Vault - `openlit.get_secrets()`

Below are the parameters for use with the SDK for OpenLIT Vault for secret management:

| Parameter         | Description                                                                                                                        |
|-------------------|------------------------------------------------------------------------------------------------------------------------------------|
| `url`             | Sets the Openlit URL. Defaults to the `OPENLIT_URL` environment variable.                                                          |
| `api_key`         | Sets the OpenLIT API Key. Can also be provided via the `OPENLIT_API_KEY` environment variable.                                     |
| `key`            | Sets the key to fetch a specific secret.     Optional                                                   |
| `should_set_env`        | Boolean value that sets all the secrets as environment variables for the application. Optional                                                     |
| `tags`       | Sets the tags for fetching only the secrets that have the mentioned tags assigned. Optional                                                                                |


### OpenLIT Rule Engine - `openlit.evaluate_rule()`

Evaluate trace attributes against the OpenLIT Rule Engine to retrieve matching rules and associated entities (contexts, prompts, evaluation configurations).

| Parameter             | Description                                                                                                                        |
|-----------------------|------------------------------------------------------------------------------------------------------------------------------------|
| `url`                 | Sets the OpenLIT URL. Defaults to the `OPENLIT_URL` environment variable.                                                          |
| `api_key`             | Sets the OpenLIT API Key. Can also be provided via the `OPENLIT_API_KEY` environment variable.                                     |
| `entity_type`         | Type of entity to match: `"context"`, `"prompt"`, or `"evaluation"`.                                                               |
| `fields`              | Dictionary of trace attributes to evaluate against rules. e.g. `{"gen_ai.system": "openai", "gen_ai.request.model": "gpt-4"}`     |
| `include_entity_data` | If `True`, include full entity data in the response. Default: `False`. Optional                                                    |
| `entity_inputs`       | Optional dictionary of inputs for entity resolution (e.g. prompt variables, version).                                              |

#### Example

```python
import openlit

# Evaluate rules to get matching contexts
result = openlit.evaluate_rule(
    entity_type="context",
    fields={
        "gen_ai.system": "openai",
        "gen_ai.request.model": "gpt-4",
        "service.name": "my-app",
    },
    include_entity_data=True,
)

if result:
    print("Matching rules:", result["matchingRuleIds"])
    print("Entities:", result["entities"])
    # Use with evaluations:
    # contexts = result.get("entity_data", {})
```

### Score ingestion - `openlit.log_score()`

Attach numeric, boolean, or categorical scores and user feedback to a GenAI span. When called inside an instrumented LLM request, the score auto-attaches to the active span.

| Parameter | Description |
|-----------|-------------|
| `name` | Score name, for example `user_feedback` or `quality`. |
| `value` | Numeric, boolean, or categorical score value. |
| `span` | Optional explicit OpenTelemetry span. |
| `trace_id` | Optional trace ID for async feedback against a past trace. |
| `span_id` | Optional span ID for async feedback against a past trace. |
| `comment` | Optional explanation or reviewer comment. |
| `idempotency_key` | Optional key to deduplicate score updates. |
| `metadata` | Optional dictionary of extra event attributes. |

#### Example

```python
import openlit

openlit.init()

# Thumbs up/down style feedback on the current span
openlit.log_score("user_feedback", True, comment="Helpful response")

# Numeric reviewer score
openlit.log_score("quality", 0.85, metadata={"reviewer": "human"})

# Categorical label
openlit.log_score("category", "accurate")
```

## Manual tracing

See [Manual tracing](https://docs.openlit.io/latest/sdk/features/tracing#manual-tracing)
for synchronous and asynchronous examples and content-capture settings.

## 🛣️ Roadmap

We are dedicated to continuously improving OpenLIT SDKs. Here's a look at what's been accomplished and what's on the horizon:

| Feature                                                                                      | Status        |
|----------------------------------------------------------------------------------------------|---------------|
| [OpenTelmetry auto-instrumentation for LLM Providers like OpenAI, Anthropic]()               | ✅ Completed  |
| [OpenTelmetry auto-instrumentation for Vector databases like Pinecone, Chroma]()             | ✅ Completed  |
| [OpenTelmetry auto-instrumentation for LLM Frameworks like LangChain, LlamaIndex]()          | ✅ Completed  |
| [OpenTelemetry-native auto-instrumentation for NVIDIA GPU Monitoring](https://docs.openlit.io/latest/sdk/features/gpu)           | ✅ Completed  |
| [Real-Time Guardrails Implementation](https://docs.openlit.io/latest/sdk/features/guardrails)                                                      | ✅ Completed    |
| [Programmatic Evaluation for LLM Response](https://docs.openlit.io/latest/sdk/features/evaluations)                                                      | ✅ Completed    |
| [OpenTelemetry-native AI Agent Observability]()             | ✅ Completed  |


## 🌱 Contributing

Whether it's big or small, we love contributions 💚. Check out our [Contribution guide](../../CONTRIBUTING.md) to get started

Unsure where to start? Here are a few ways to get involved:

- Join our [Slack](https://join.slack.com/t/openlit/shared_invite/zt-2etnfttwg-TjP_7BZXfYg84oAukY8QRQ) or [Discord](https://discord.gg/rjvTm6zd) community to discuss ideas, share feedback, and connect with both our team and the wider OpenLIT community.

Your input helps us grow and improve, and we're here to support you every step of the way.

## 💚 Community & Support

Connect with the OpenLIT community and maintainers for support, discussions, and updates:

- 🌟 If you like it, Leave a star on our [GitHub](https://github.com/openlit/openlit/)
- 🌍 Join our [Slack](https://join.slack.com/t/openlit/shared_invite/zt-2etnfttwg-TjP_7BZXfYg84oAukY8QRQ) or [Discord](https://discord.gg/CQnXwNT3) community for live interactions and questions.
- 🐞 Report bugs on our [GitHub Issues](https://github.com/openlit/openlit/issues) to help us improve OpenLIT.
- 𝕏 Follow us on [X](https://x.com/openlit_io) for the latest updates and news.
