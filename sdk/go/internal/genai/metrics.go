package genai

import (
	"context"
	"errors"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"
	semconv "go.opentelemetry.io/otel/semconv/v1.41.0"
)

var (
	durationBuckets      = []float64{0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60}
	mcpBuckets           = append(durationBuckets[:len(durationBuckets):len(durationBuckets)], 120, 300)
	agentDurationBuckets = []float64{
		0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600, 1800, 3600, 7200, 21600, 43200, 86400,
	}
	databaseBuckets = []float64{0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10}
	tokenBuckets    = []float64{
		1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216, 67108864,
	}
	callBuckets = []float64{1, 2, 4, 8, 16, 32, 64, 128}
	costBuckets = []float64{1e-5, 1e-4, 1e-3, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 10, 50, 100}
)

// Which attributes the metrics of each kind of operation have. The conventions keep
// anything with many different values, such as ids, out of metrics.
var (
	callLabels = []attribute.Key{
		semconv.GenAIOperationNameKey, semconv.GenAIProviderNameKey, semconv.GenAIRequestModelKey,
		semconv.GenAIResponseModelKey, ResponseServiceTier, semconv.OpenAIResponseSystemFingerprintKey, semconv.GenAIAgentNameKey,
		semconv.ServerAddressKey, semconv.ServerPortKey, semconv.ErrorTypeKey,
	}
	fetchLabels = []attribute.Key{
		semconv.GenAIOperationNameKey, semconv.GenAIProviderNameKey, semconv.GenAIResponseModelKey,
		semconv.ServerAddressKey, semconv.ServerPortKey, semconv.ErrorTypeKey,
	}
	costLabels = []attribute.Key{
		semconv.GenAIOperationNameKey, semconv.GenAIProviderNameKey, semconv.GenAIRequestModelKey,
		semconv.GenAIResponseModelKey, semconv.GenAIAgentNameKey, UsageEstimated,
	}
	agentLabels = []attribute.Key{
		semconv.GenAIOperationNameKey, semconv.GenAIRequestModelKey, semconv.GenAIAgentNameKey,
		AgentInvocationRoot, semconv.ErrorTypeKey,
	}
	agentCallLabels = []attribute.Key{semconv.GenAIOperationNameKey, semconv.GenAIAgentNameKey}
	toolLabels      = []attribute.Key{
		semconv.GenAIToolNameKey, semconv.GenAIToolTypeKey, semconv.GenAIAgentNameKey, semconv.ErrorTypeKey,
	}
	retrievalLabels = []attribute.Key{semconv.GenAIOperationNameKey, semconv.ErrorTypeKey}
	databaseLabels  = []attribute.Key{
		semconv.DBSystemNameKey, semconv.DBOperationNameKey, semconv.DBCollectionNameKey,
		semconv.DBNamespaceKey, semconv.ServerAddressKey, semconv.ServerPortKey, semconv.ErrorTypeKey,
	}
	mcpLabels = []attribute.Key{
		semconv.McpMethodNameKey, semconv.McpProtocolVersionKey, semconv.GenAIOperationNameKey,
		semconv.GenAIToolNameKey, semconv.GenAIPromptNameKey, RPCStatusCode, semconv.ErrorTypeKey,
	}
)

// timer is the duration metric of a kind of operation.
type timer struct {
	histogram metric.Float64Histogram
	labels    []attribute.Key
}

type instruments struct {
	timers         map[Kind]timer
	embeddingInput metric.Int64Histogram
	input, output  metric.Int64Histogram
	// How many tokens were used, which unlike the histograms counts the cached ones apart.
	usedInput, usedOutput, usedCacheRead, usedCacheWrite, usedReasoning metric.Int64Counter
	firstChunk, nextChunk                                               metric.Float64Histogram
	modelCalls, toolCalls                                               metric.Int64Histogram
	cost                                                                metric.Float64Histogram
}

func newInstruments(meter metric.Meter) (*instruments, error) {
	var failures []error
	seconds := func(name, description string, buckets []float64) metric.Float64Histogram {
		histogram, err := meter.Float64Histogram(name, metric.WithDescription(description),
			metric.WithUnit("s"), metric.WithExplicitBucketBoundaries(buckets...))
		failures = append(failures, err)
		return histogram
	}
	counts := func(name, description, unit string, buckets []float64) metric.Int64Histogram {
		histogram, err := meter.Int64Histogram(name, metric.WithDescription(description),
			metric.WithUnit(unit), metric.WithExplicitBucketBoundaries(buckets...))
		failures = append(failures, err)
		return histogram
	}
	used := func(name, description string) metric.Int64Counter {
		counter, err := meter.Int64Counter("gen_ai.client.inference.usage."+name,
			metric.WithDescription(description), metric.WithUnit("{token}"))
		failures = append(failures, err)
		return counter
	}
	agents := seconds("gen_ai.invoke_agent.duration",
		"Measures the duration of an in-process agent or workflow invocation.", agentDurationBuckets)
	retrievals := seconds("gen_ai.retrieval.duration", "Duration of a retrieval operation.", durationBuckets)
	cost, err := meter.Float64Histogram(string(UsageCost), metric.WithDescription("Cost of model calls."),
		metric.WithUnit("USD"), metric.WithExplicitBucketBoundaries(costBuckets...))
	failures = append(failures, err)
	return &instruments{
		timers: map[Kind]timer{
			KindInference: {seconds("gen_ai.client.inference.duration",
				"GenAI client inference operation duration.", durationBuckets), callLabels},
			KindEmbeddings: {seconds("gen_ai.client.embeddings.duration",
				"GenAI client embeddings operation duration.", durationBuckets), callLabels},
			KindFetch: {seconds("gen_ai.client.operation.duration",
				"GenAI operation duration.", durationBuckets), fetchLabels},
			KindRemoteAgent: {seconds("gen_ai.client.invoke_agent.duration",
				"GenAI client invoke agent operation duration.", agentDurationBuckets), callLabels},
			KindAgent:    {agents, agentLabels},
			KindWorkflow: {agents, agentLabels},
			KindTool: {seconds("gen_ai.execute_tool.duration",
				"Measures the duration of a tool execution.", durationBuckets), toolLabels},
			KindRetrieval: {retrievals, retrievalLabels},
			KindSearch:    {retrievals, retrievalLabels},
			KindDatabase: {seconds("db.client.operation.duration",
				"Duration of database client operations.", databaseBuckets), databaseLabels},
			KindMCPClient: {seconds("mcp.client.operation.duration",
				"Duration of MCP requests, as seen by the client.", mcpBuckets), mcpLabels},
			KindMCPServer: {seconds("mcp.server.operation.duration",
				"Duration of MCP requests, as seen by the server.", mcpBuckets), mcpLabels},
		},
		embeddingInput: counts("gen_ai.client.embeddings.operation.input_tokens",
			"The number of input tokens used per embeddings operation.", "{token}", tokenBuckets),
		input: counts("gen_ai.client.inference.operation.input_tokens",
			"The number of input (prompt) tokens used per inference operation.", "{token}", tokenBuckets),
		output: counts("gen_ai.client.inference.operation.output_tokens",
			"The number of output (completion) tokens used per inference operation.", "{token}", tokenBuckets),
		usedInput:      used("input_tokens", "The number of input (prompt) tokens used, including cached tokens."),
		usedOutput:     used("output_tokens", "The number of output (completion) tokens used, including reasoning tokens."),
		usedCacheRead:  used("cache_read.input_tokens", "The number of input tokens served from a provider-managed cache."),
		usedCacheWrite: used("cache_write.input_tokens", "The number of input tokens written to a provider-managed cache."),
		usedReasoning:  used("reasoning.output_tokens", "The number of output tokens used for reasoning."),
		firstChunk: seconds("gen_ai.client.inference.time_to_first_chunk",
			"Time from the start of an inference operation to the first chunk of its response.", durationBuckets),
		nextChunk: seconds("gen_ai.client.inference.time_per_output_chunk",
			"Time per output chunk, for each chunk after the first.", durationBuckets),
		modelCalls: counts("gen_ai.invoke_agent.inference_calls",
			"The number of inference (model) calls an agent makes during a single invocation.",
			"{inference_call}", callBuckets),
		toolCalls: counts("gen_ai.invoke_agent.tool_calls",
			"The number of tool calls an agent makes during a single invocation.", "{tool_call}", callBuckets),
		cost: cost,
	}, errors.Join(failures...)
}

func (i *instruments) recordTokens(ctx context.Context, usage Usage, labels attribute.Set) {
	withLabels := metric.WithAttributeSet(labels)
	i.input.Record(ctx, count(usage.Input), withLabels)
	i.output.Record(ctx, count(usage.Output), withLabels)
	// No provider here tells text tokens from others.
	modality := attribute.NewSet(append(labels.ToSlice(), TokenModality.String("unknown"))...)
	for _, item := range []struct {
		counter metric.Int64Counter
		tokens  *int64
		labels  attribute.Set
	}{
		{i.usedInput, usage.Input, modality}, {i.usedOutput, usage.Output, modality},
		{i.usedCacheRead, usage.CacheRead, modality}, {i.usedCacheWrite, usage.CacheWrite, modality},
		{i.usedReasoning, usage.Reasoning, labels},
	} {
		if tokens := count(item.tokens); tokens > 0 {
			item.counter.Add(ctx, tokens, metric.WithAttributeSet(item.labels))
		}
	}
}
