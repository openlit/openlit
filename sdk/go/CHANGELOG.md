# Changelog

All notable changes to the OpenLIT Go SDK will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- Rebuilt to record the same data as version 2 of the Python and TypeScript SDKs, by the OpenTelemetry GenAI conventions. See [Migrate to Go SDK 0.3](https://docs.openlit.io/latest/sdk/migrate-go-0-3)
- Apps keep the client of their provider and give it `openlit.HTTPClient()`. The `instrumentation/*` packages are gone
- Needs Go 1.26 or later

### Added
- Google Gemini, Vertex AI, Amazon Bedrock, Cohere, Ollama, OCI, ElevenLabs, Firecrawl, and providers with an OpenAI-compatible API
- Chroma, Pinecone, Qdrant, Milvus and Astra DB, with `vectordb` for those that use gRPC
- `openlitmcp` for MCP clients and servers
- `StartAgent`, `StartWorkflow`, `StartTool`, `StartRetrieval`, `StartTrace`, `Trace` and `WrapTool`
- `WithAttributes`, `WithSession` and `WithAgentVersion`, and an automatic `openlit.agent.version_hash`
- Redaction of secrets and personal data
- Host, runtime and GPU metrics

### Removed
- `EvaluateRule()`
- The `semconv` package

## [0.2.0] - 2026-03-25

### Added
- `EvaluateRule()` — Rule Engine SDK function to evaluate trace attributes against OpenLIT rules and retrieve matching contexts, prompts, and evaluation configs
- `RuleEntityType` constants: `RuleEntityContext`, `RuleEntityPrompt`, `RuleEntityEvaluation`
- `EvaluateRuleOptions` and `EvaluateRuleResult` types for structured request/response
- Environment variable fallbacks: `OPENLIT_URL` and `OPENLIT_API_KEY`
- Standalone HTTP call — does not require `openlit.Init()`
- Unit tests with `httptest` for all success/error/timeout paths
- Documentation in README with usage examples and parameter reference

## [0.1.0] - 2026-02-26

### Added
- Initial release of the OpenLIT Go SDK
- OpenTelemetry-native instrumentation for OpenAI (chat completions, streaming, embeddings, image generation)
- OpenTelemetry-native instrumentation for Anthropic (messages, streaming, tool use)
- Automatic token usage tracking with `gen_ai.client.token.usage` histogram
- Operation duration metric `gen_ai.client.operation.duration`
- Streaming metrics: `gen_ai.server.time_to_first_token`, `gen_ai.server.time_per_output_token`, `gen_ai.client.operation.time_to_first_chunk`, `gen_ai.client.operation.time_per_output_chunk`, `gen_ai.server.request.duration`
- Error-path metrics with `error.type` dimension on all non-streaming operations
- Automatic cost calculation using built-in pricing data
- Prompt cache token tracking for Anthropic (`cache_creation_input_tokens`, `cache_read_input_tokens`)
- `DisableCaptureMessageContent` flag for privacy-sensitive workloads
- Configurable OTLP endpoint, headers, export interval, and timeouts
- `openlit.sdk.version` resource attribute on all telemetry
- OTel semantic conventions alignment with Python and TypeScript SDKs
