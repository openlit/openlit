# OpenLIT Go SDK

Records AI applications written in Go with OpenTelemetry: model calls, agents, tools, MCP and vector databases, with token usage and cost. What it records follows the [OpenTelemetry GenAI conventions](https://github.com/open-telemetry/semantic-conventions/tree/main/docs/gen-ai) and is the same as in the [Python](../python) and [TypeScript](../typescript) SDKs.

[![Go Reference](https://pkg.go.dev/badge/github.com/openlit/openlit/sdk/go.svg)](https://pkg.go.dev/github.com/openlit/openlit/sdk/go)
[![Go Report Card](https://goreportcard.com/badge/github.com/openlit/openlit/sdk/go)](https://goreportcard.com/report/github.com/openlit/openlit/sdk/go)

## Installation

```bash
go get github.com/openlit/openlit/sdk/go
```

Needs Go 1.26 or later. Coming from version 0.2? See [Migrate to Go SDK 0.3](https://docs.openlit.io/latest/sdk/migrate-go-0-3).

## Quick start

Start OpenLIT once, and give your clients its HTTP client:

```go
package main

import (
	"context"
	"fmt"
	"log"

	"github.com/openai/openai-go/v3"
	"github.com/openai/openai-go/v3/option"
	openlit "github.com/openlit/openlit/sdk/go"
)

func main() {
	ctx := context.Background()
	if err := openlit.Init(openlit.Config{
		ServiceName:  "my-ai-app",
		OTLPEndpoint: "http://127.0.0.1:4318",
	}); err != nil {
		log.Print(err)
	}
	defer openlit.Shutdown(ctx)

	client := openai.NewClient(option.WithHTTPClient(openlit.HTTPClient()))
	answer, err := client.Chat.Completions.New(ctx, openai.ChatCompletionNewParams{
		Model:    openai.ChatModelGPT4o,
		Messages: []openai.ChatCompletionMessageParamUnion{openai.UserMessage("What is OpenTelemetry?")},
	})
	if err != nil {
		log.Print(err)
		return
	}
	fmt.Println(answer.Choices[0].Message.Content)
}
```

Without an endpoint, telemetry is printed to the console.

## What it records

| What | How |
| --- | --- |
| OpenAI, Azure OpenAI, Anthropic, Gemini, Vertex AI, Amazon Bedrock, Cohere, Mistral, Groq, Ollama, OCI, ElevenLabs, and any provider with an OpenAI-compatible API | `openlit.HTTPClient()` |
| Chroma, Pinecone, Qdrant and Astra DB over HTTP; Firecrawl | `openlit.HTTPClient()` |
| Qdrant, Pinecone and Milvus over gRPC | `vectordb.DialOption()` |
| MCP clients and servers | `openlitmcp.Instrument()` |
| Agents, workflows, tools and your own code | `openlit.StartAgent()`, `StartWorkflow()`, `StartTool()`, `StartRetrieval()`, `Trace()` |
| LangChainGo tools | `openlit.WrapTool()` |

`openlit.Transport()` wraps an `http.RoundTripper` of your own. With `InstrumentDefaultTransport`, every client that uses `http.DefaultTransport` is recorded.

```go
ctx, agent := openlit.StartAgent(ctx, openlit.Agent{Name: "support", Session: "chat-42"})
answer, err := client.Chat.Completions.New(ctx, params) // Inside the agent's span.
agent.End(err)
```

## Settings

Set them in `openlit.Config` or with environment variables: see [Configuration](https://docs.openlit.io/latest/sdk/configuration). `RedactContent` hides API keys, emails, card numbers and similar data in everything recorded.

## Documentation

- [Go SDK](https://docs.openlit.io/latest/sdk/go-overview)
- [Custom attributes, sessions and agent versions](https://docs.openlit.io/latest/sdk/features/custom-attributes)
- [Custom model prices](https://docs.openlit.io/latest/sdk/features/pricing)
- [Destinations](https://docs.openlit.io/latest/sdk/destinations/overview)

## License

Apache 2.0. See [LICENSE](../../LICENSE).
