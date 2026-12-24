<div align="center">
<img src="https://github.com/openlit/.github/blob/main/profile/assets/wide-logo-no-bg.png?raw=true" alt="OpenLIT Logo" width="30%">
<h3>OpenTelemetry-native SDK for</h3>
<h1>OpenLIT — the open-source agent harness engineering platform</h1>

**[Documentation](https://docs.openlit.io/) | [Quickstart](#-getting-started-with-llm-observability) | [Roadmap](#️-roadmap) | [Feature Request](https://github.com/openlit/openlit/issues/new?assignees=&labels=%3Araised_hand%3A+Up+for+Grabs%2C+%3Arocket%3A+Feature&projects=&template=feature-request.md&title=%5BFeat%5D%3A) | [Report a Bug](https://github.com/openlit/openlit/issues/new?assignees=&labels=%3Abug%3A+Bug%2C+%3Araised_hand%3A+Up+for+Grabs&projects=&template=bug.md&title=%5BBug%5D%3A)** 

[![OpenLIT](https://img.shields.io/badge/OpenLIT-orange)](https://github.com/openlit/openlit)
[![License](https://img.shields.io/github/license/openlit/openlit?label=License&logo=github&color=f80&logoColor=white)](https://github.com/openlit/openlit/blob/main/LICENSE)
[![Downloads](https://img.shields.io/npm/dw/openlit)](https://www.npmjs.com/package/openlit)
[![GitHub Last Commit](https://img.shields.io/github/last-commit/openlit/openlit)](https://github.com/openlit/openlit/pulse)
[![GitHub Contributors](https://img.shields.io/github/contributors/openlit/openlit)](https://github.com/openlit/openlit/graphs/contributors)

[![Slack](https://img.shields.io/badge/Slack-4A154B?logo=slack&logoColor=white)](https://join.slack.com/t/openlit/shared_invite/zt-2etnfttwg-TjP_7BZXfYg84oAukY8QRQ)
[![X](https://img.shields.io/badge/follow-%40openlit__io-1DA1F2?logo=x&style=social)](https://twitter.com/openlit_io)

![OpenLIT Connections Banner](https://github.com/openlit/.github/blob/main/profile/assets/openlit-integrations-banner.png?raw=true)

</div>

OpenLIT is the open-source agent harness engineering platform. This TypeScript SDK is the OpenTelemetry-native auto-instrumentation library for tracing LLMs, agents, and vector databases — with one line of code. Send traces and metrics to OpenLIT or to existing tools like Grafana, Datadog, and New Relic.

The SDK follows and maintains the [OpenTelemetry GenAI Semantic Conventions](https://github.com/open-telemetry/semantic-conventions/tree/main/docs/gen-ai) with the OpenTelemetry community.

## ⚡ Features

- 🔎 **Auto Instrumentation**: Works with 40+ LLM providers, agent frameworks, vector databases and web frameworks with one line of code.
- 🔭 **OpenTelemetry-Native**: Vendor-neutral. Send traces and metrics to your existing observability tool like Prometheus and Jaeger.
- 💲 **Cost Tracking**: Records what each model call costs, with your own prices for custom and fine-tuned models.
- 🧩 **Built on Upstream OpenTelemetry**: Uses the OpenTelemetry GenAI instrumentations where they exist, and adds cost, agent versions and more libraries.
- 🔒 **Redaction**: Hides secrets and personal data in what is recorded, if you turn it on.

## Auto Instrumentation Capabilities

| LLMs | Agents and frameworks | Databases | Web |
| --- | --- | --- | --- |
| [✅ OpenAI](https://docs.openlit.io/latest/sdk/integrations/openai) | [✅ OpenAI Agents](https://docs.openlit.io/latest/sdk/integrations/openai-agents) | [✅ Chroma](https://docs.openlit.io/latest/sdk/integrations/chromadb) | ✅ HTTP and fetch |
| [✅ Anthropic](https://docs.openlit.io/latest/sdk/integrations/anthropic) | [✅ Claude Agent SDK](https://docs.openlit.io/latest/sdk/integrations/claude-agent-sdk) | [✅ Pinecone](https://docs.openlit.io/latest/sdk/integrations/pinecone) | ✅ Express |
| [✅ Azure OpenAI](https://docs.openlit.io/latest/sdk/integrations/azure-openai) | [✅ LangChain](https://docs.openlit.io/latest/sdk/integrations/langchain) | [✅ Qdrant](https://docs.openlit.io/latest/sdk/integrations/qdrant) | ✅ Fastify |
| [✅ Azure AI Inference](https://docs.openlit.io/latest/sdk/integrations/azure-ai-inference) | [✅ LangGraph](https://docs.openlit.io/latest/sdk/integrations/langgraph) | [✅ Milvus](https://docs.openlit.io/latest/sdk/integrations/milvus) | ✅ Koa |
| [✅ AWS Bedrock](https://docs.openlit.io/latest/sdk/integrations/bedrock) | [✅ LlamaIndex](https://docs.openlit.io/latest/sdk/integrations/llama-index) | [✅ Astra DB](https://docs.openlit.io/latest/sdk/integrations/astradb) | ✅ Hapi |
| [✅ Google AI Studio](https://docs.openlit.io/latest/sdk/integrations/google-ai-studio) | [✅ Vercel AI SDK](https://docs.openlit.io/latest/sdk/integrations/vercel-ai) | ✅ PostgreSQL | ✅ NestJS |
| [✅ Google Vertex AI](https://docs.openlit.io/latest/sdk/integrations/vertexai) | [✅ Strands Agents](https://docs.openlit.io/latest/sdk/integrations/strands) |  |  |
| [✅ Cohere](https://docs.openlit.io/latest/sdk/integrations/cohere) | ✅ BeeAI |  |  |
| [✅ Mistral](https://docs.openlit.io/latest/sdk/integrations/mistral) | ✅ Cursor SDK |  |  |
| [✅ Groq](https://docs.openlit.io/latest/sdk/integrations/groq) | [✅ Browser Use](https://docs.openlit.io/latest/sdk/integrations/browser-use) |  |  |
| [✅ Together AI](https://docs.openlit.io/latest/sdk/integrations/together) | [✅ MCP](https://docs.openlit.io/latest/sdk/integrations/mcp) |  |  |
| [✅ Ollama](https://docs.openlit.io/latest/sdk/integrations/ollama) | [✅ Mem0](https://docs.openlit.io/latest/sdk/integrations/mem0) |  |  |
| [✅ vLLM](https://docs.openlit.io/latest/sdk/integrations/vllm) | [✅ Letta](https://docs.openlit.io/latest/sdk/integrations/letta) |  |  |
| [✅ Hugging Face](https://docs.openlit.io/latest/sdk/integrations/huggingface) | [✅ Firecrawl](https://docs.openlit.io/latest/sdk/integrations/firecrawl) |  |  |
| [✅ Replicate](https://docs.openlit.io/latest/sdk/integrations/replicate) |  |  |  |
| [✅ AI21](https://docs.openlit.io/latest/sdk/integrations/ai21) |  |  |  |
| [✅ TypeSafe Jev](https://docs.openlit.io/latest/sdk/integrations/typesafe) |  |  |  |
| ✅ DigitalOcean Gradient |  |  |  |
| [✅ ElevenLabs](https://docs.openlit.io/latest/sdk/integrations/elevenlabs) |  |  |  |
| [✅ AssemblyAI](https://docs.openlit.io/latest/sdk/integrations/assemblyai) |  |  |  |
| [✅ Portkey](https://docs.openlit.io/latest/sdk/integrations/portkey) |  |  |  |
| [✅ Sarvam AI](https://docs.openlit.io/latest/sdk/integrations/sarvam) |  |  |  |
| [✅ Prem AI](https://docs.openlit.io/latest/sdk/integrations/premai) |  |  |  |
| [✅ Julep AI](https://docs.openlit.io/latest/sdk/integrations/julep-ai) |  |  |  |
| [✅ OCI Generative AI](https://docs.openlit.io/latest/sdk/integrations/oci) |  |  |  |

## Supported Destinations

- [✅ OpenTelemetry Collector](https://docs.openlit.io/latest/sdk/destinations/otelcol)
- [✅ Prometheus + Tempo](https://docs.openlit.io/latest/sdk/destinations/prometheus-tempo)
- [✅ Prometheus + Jaeger](https://docs.openlit.io/latest/sdk/destinations/prometheus-jaeger)
- [✅ Grafana Cloud](https://docs.openlit.io/latest/sdk/destinations/grafanacloud)
- [✅ New Relic](https://docs.openlit.io/latest/sdk/destinations/new-relic)
- [✅ Elastic](https://docs.openlit.io/latest/sdk/destinations/elastic)
- [✅ HyperDX](https://docs.openlit.io/latest/sdk/destinations/hyperdx)
- [✅ DataDog](https://docs.openlit.io/latest/sdk/destinations/datadog)
- [✅ SigNoz](https://docs.openlit.io/latest/sdk/destinations/signoz)
- [✅ OneUptime](https://docs.openlit.io/latest/sdk/destinations/oneuptime)
- [✅ Dynatrace](https://docs.openlit.io/latest/sdk/destinations/dynatrace)
- [✅ OpenObserve](https://docs.openlit.io/latest/sdk/destinations/openobserve)
- [✅ Highlight.io](https://docs.openlit.io/latest/sdk/destinations/highlight)

## Supported Metrics

Names follow the OpenTelemetry conventions:

- `gen_ai.client.inference.duration` and `gen_ai.client.embeddings.duration`
- `gen_ai.client.inference.time_to_first_chunk` and `gen_ai.client.inference.time_per_output_chunk`
- `gen_ai.client.inference.usage.input_tokens` and `gen_ai.client.inference.usage.output_tokens`
- `gen_ai.invoke_agent.duration`, `gen_ai.invoke_agent.inference_calls` and `gen_ai.invoke_agent.tool_calls`
- `gen_ai.execute_tool.duration`, `gen_ai.retrieval.duration` and `gen_ai.client.operation.duration`
- `mcp.client.operation.duration` and `mcp.server.operation.duration`
- `db.client.operation.duration` and `http.client.request.duration`
- `hw.gpu.*` with `collectGpuStats`
- `gen_ai.usage.cost` in USD, which OpenLIT adds

## 💿 Installation

```bash
npm install openlit
```

Needs Node.js 22.15 or later. Coming from version 1? See [Migrate to TypeScript SDK 2](https://docs.openlit.io/latest/sdk/migrate-typescript-2).

## 🚀 Getting Started

### Step 1: Install OpenLIT

Open your command line or terminal and run:

```bash
npm install openlit
```

### Step 2: Initialize OpenLIT in your Application

Integrate OpenLIT into your AI applications by adding the following lines to your code.

```typescript
import openlit from 'openlit';

openlit.init();
```

Do this before your app loads the libraries to record. For an app written as ES modules, start OpenLIT with Node instead:

```bash
node --import openlit/register app.mjs
```

Configure the telemetry data destination as follows:

| Purpose                                   | Parameter/Environment Variable                   | For Sending to OpenLIT         |
|-------------------------------------------|--------------------------------------------------|--------------------------------|
| Send data to an HTTP OTLP endpoint        | `otlpEndpoint` or `OTEL_EXPORTER_OTLP_ENDPOINT` | `"http://127.0.0.1:4318"`     |
| Authenticate telemetry backends           | `otlpHeaders` or `OTEL_EXPORTER_OTLP_HEADERS`   | Not required by default       |

> 💡 Info: If `otlpEndpoint` or `OTEL_EXPORTER_OTLP_ENDPOINT` is not provided, the OpenLIT SDK will output traces directly to your console, which is recommended during the development phase.

#### Example

---

<details>
  <summary>Initialize using Function Arguments</summary>
  
  ---

Add the following two lines to your application code:

```typescript
import openlit from 'openlit';

openlit.init({ 
  otlpEndpoint: 'YOUR_OTEL_ENDPOINT',
  otlpHeaders: { Authorization: 'YOUR_OTEL_ENDPOINT_AUTH' }
});
```

</details>

---

<details>

  <summary>Initialize using Environment Variables</summary>

---

Add the following two lines to your application code:

```typescript
import openlit from "openlit"

openlit.init()
```

Then, configure the your OTLP endpoint using environment variable:

```env
export OTEL_EXPORTER_OTLP_ENDPOINT="YOUR_OTEL_ENDPOINT"
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=YOUR_OTEL_ENDPOINT_AUTH"
```

</details>

---

### Step 3: Visualize and Optimize!
Now that your LLM observability data is being collected and sent to configured OpenTelemetry destination, the next step is to visualize and analyze this data. This will help you understand your LLM application's performance and behavior and identify where it can be improved.

If you want to use OpenLIT's Observability Dashboard to monitor LLM usage—like cost, tokens, and user interactions—please check out our [Quickstart Guide](https://docs.openlit.io/latest/openlit/quickstart-ai-observability).

If you're sending metrics and traces to other observability tools, take a look at our [Connections Guide](https://docs.openlit.io/latest/sdk/destinations/overview) to start using a pre-built dashboard we have created for these tools.

![](https://github.com/openlit/.github/blob/main/profile/assets/openlit-client-1.png?raw=true)

## Configuration

The most used options of `openlit.init()`. See [all of them](https://docs.openlit.io/latest/sdk/configuration) with their environment variables.

| Option | Description | Default |
| --- | --- | --- |
| `serviceName` | Names this service | `"default"` |
| `environment` | Deployment environment, such as `"production"` | `"default"` |
| `otlpEndpoint` | Where to send telemetry. Prints to the console if unset | |
| `otlpHeaders` | Headers for the endpoint, such as an API key | |
| `captureMessageContent` | Record prompts and responses | `true` |
| `redactContent` | Hide secrets and personal data in what is recorded | `false` |
| `customAttributes` | Added to every span | |
| `disabledInstrumentors` | Libraries to leave alone, such as `["http"]` | |
| `pricingJson` | File, URL or object with your own model prices | |

### Add attributes, sessions and agent versions

```typescript
await openlit.attributes({ 'user.id': 'u_123', feature: 'search' }, () => agent.run(question));
await openlit.session('chat-42', () => agent.run(question));
await openlit.agentVersion('v3', () => agent.run(question));
```

OpenLIT also records `openlit.agent.version_hash`, which changes when the system prompt, tools, model or settings change.

### Trace your own functions

```typescript
const search = openlit.trace(async function search(query: string) {
  // ...
});
```

Call `await openlit.shutdown()` before `process.exit()`, so that nothing is lost.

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
