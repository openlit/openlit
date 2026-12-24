// Package genai records GenAI operations: their spans, metrics, content and cost.
//
// Everything that describes a model call goes through here, whichever client made it,
// so that each rule of the OpenTelemetry GenAI conventions is written down once.
package genai

import (
	"go.opentelemetry.io/otel/attribute"
	// The last version with the GenAI names, which have moved to a repository of their
	// own that has no Go package yet.
	semconv "go.opentelemetry.io/otel/semconv/v1.41.0"
)

// In the GenAI conventions, but not in the package above.
const (
	RequestServiceTier   = attribute.Key("gen_ai.request.service_tier")
	ResponseServiceTier  = attribute.Key("gen_ai.response.service_tier")
	RequestReasoning     = attribute.Key("gen_ai.request.reasoning.level")
	RequestPreviousID    = attribute.Key("gen_ai.request.previous_response.id")
	RequestStreamCursor  = attribute.Key("gen_ai.request.stream_cursor")
	ResponseStatus       = attribute.Key("gen_ai.response.status")
	CacheWriteTokens     = attribute.Key("gen_ai.usage.cache_write.input_tokens")
	RetrievalTopK        = attribute.Key("gen_ai.retrieval.top_k")
	AgentInvocationRoot  = attribute.Key("gen_ai.agent.invocation.root")
	TokenModality        = attribute.Key("gen_ai.token.modality")
	JSONRPCRequestID     = semconv.JSONRPCRequestIDKey
	RPCStatusCode        = attribute.Key("rpc.status_code")
	DBQueryParameterStem = "db.query.parameter."
)

// Our own, listed in sdk/shared/names.json so that every SDK uses the same.
const (
	// OpenTelemetry has no released convention for cost yet:
	// https://github.com/open-telemetry/semantic-conventions-genai/pull/443
	UsageCost         = attribute.Key("gen_ai.usage.cost")
	UsageCostCurrency = attribute.Key("gen_ai.usage.cost.currency")
	// AgentVersionHash fingerprints an agent's prompt, tools, model and settings.
	AgentVersionHash = attribute.Key("openlit.agent.version_hash")
	// UsageEstimated is set when the provider gave no token counts, so they and the cost
	// are estimates.
	UsageEstimated = attribute.Key("openlit.usage.estimated")
	FunctionArgs   = attribute.Key("openlit.function.args")
	FunctionResult = attribute.Key("openlit.function.result")
)

// Operations, as gen_ai.operation.name has them.
const (
	Chat            = "chat"
	TextCompletion  = "text_completion"
	GenerateContent = "generate_content"
	Moderation      = "moderation"
	Embeddings      = "embeddings"
	FetchResponse   = "fetch_response"
	Retrieval       = "retrieval"
	ExecuteTool     = "execute_tool"
	InvokeAgent     = "invoke_agent"
	InvokeWorkflow  = "invoke_workflow"
)

// isModelCall tells whether a span is itself a call to a model. Agents carry the
// totals of the calls beneath them, so pricing those would count the cost twice.
func isModelCall(operation string) bool {
	return operation == Chat || operation == TextCompletion || operation == GenerateContent
}

// content holds what people, models and tools said. It is left out when the app does
// not want it recorded.
var content = map[attribute.Key]bool{
	semconv.GenAIInputMessagesKey:      true,
	semconv.GenAIOutputMessagesKey:     true,
	semconv.GenAISystemInstructionsKey: true,
	semconv.GenAIToolDefinitionsKey:    true,
	semconv.GenAIToolCallArgumentsKey:  true,
	semconv.GenAIToolCallResultKey:     true,
	semconv.GenAIRetrievalQueryTextKey: true,
	semconv.GenAIRetrievalDocumentsKey: true,
	FunctionArgs:                       true,
	FunctionResult:                     true,
}
