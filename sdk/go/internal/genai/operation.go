package genai

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/metric"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	semconv "go.opentelemetry.io/otel/semconv/v1.41.0"
	"go.opentelemetry.io/otel/trace"
)

// ScopeName is the instrumentation scope of everything recorded here.
const ScopeName = "openlit"

// SchemaURL is the version of the GenAI conventions that is followed. They are versioned
// apart from the general ones.
const SchemaURL = "https://opentelemetry.io/schemas/semconv-genai-dev/0.1.0-dev"

// Settings is what Init decided.
type Settings struct {
	Tracer trace.Tracer
	Meter  metric.Meter
	// Pricing may be nil, for no cost.
	Pricing *Pricing
	// Redactor may be nil, to record content as it is.
	Redactor            *Redactor
	CaptureContent      bool
	MaxContentLength    int
	CaptureDBParameters bool
	MetricAttributes    []attribute.KeyValue
	// DisableTokenEstimates leaves out token counts that a provider does not give.
	DisableTokenEstimates bool
	// Skip has the providers and databases to leave alone.
	Skip map[string]bool

	instruments *instruments
}

var current atomic.Pointer[Settings]

// Configure starts recording. With nil it stops.
func Configure(settings *Settings) error {
	if settings == nil {
		current.Store(nil)
		return nil
	}
	created, err := newInstruments(settings.Meter)
	settings.instruments = created
	current.Store(settings)
	return err
}

// Current gives the settings, or nil when nothing is to be recorded.
func Current() *Settings { return current.Load() }

// Kind tells operations apart by the metrics they have.
type Kind int

// The kinds of operation.
const (
	KindInference Kind = iota
	KindEmbeddings
	KindFetch
	KindRemoteAgent
	KindAgent
	KindWorkflow
	KindTool
	// KindFunction is any function of the app's own.
	KindFunction
	KindRetrieval
	// KindSearch is a retrieval that a provider runs.
	KindSearch
	KindDatabase
	KindMCPClient
	KindMCPServer
)

func (k Kind) spanKind() trace.SpanKind {
	switch k {
	case KindAgent, KindWorkflow, KindTool, KindFunction, KindRetrieval:
		return trace.SpanKindInternal
	case KindMCPServer:
		return trace.SpanKindServer
	default:
		return trace.SpanKindClient
	}
}

// Usage counts tokens. Input includes the cached ones, as the conventions want.
type Usage struct {
	Input, Output, CacheRead, CacheWrite, Reasoning *int64
	// CacheWriteHour is the part of CacheWrite that is kept for an hour, which costs more.
	CacheWriteHour *int64
}

// Operation is something in progress. Its methods may be called on nil, which records
// nothing, but not from several goroutines at once.
type Operation struct {
	settings  *Settings
	kind      Kind
	operation string
	ctx       context.Context
	span      trace.Span
	started   time.Time
	agent     *agent

	attributes map[attribute.Key]attribute.Value
	System     []Part
	Input      []Message
	Output     []Message
	Tools      []Tool
	Usage      Usage

	// joined is when the span is not ours to end, but that of the tool or client around this.
	joined, native bool
	// Answered is set once a provider accepted the request, which then is not tried again.
	Answered bool
	// Unfinished is the finish reason of answers that lack one.
	Unfinished string
	failure    error
	lastChunk  time.Time
	// The same for every chunk, as there can be thousands.
	chunkLabels metric.MeasurementOption
	done        sync.Once
}

// agent is what the operations inside an agent need to know about it.
type agent struct {
	name, conversation    string
	modelCalls, toolCalls atomic.Int64
}

type contextKey int

const (
	agentKey contextKey = iota
	attributesKey
	toolKey
)

// Start begins an operation, with a span named after it and the target it has.
// It gives nil when there is nothing to record.
func Start(ctx context.Context, kind Kind, operation, target string, attributes ...attribute.KeyValue) *Operation {
	settings := Current()
	if settings == nil {
		return nil
	}
	op := &Operation{
		settings: settings, kind: kind, operation: operation,
		attributes: make(map[attribute.Key]attribute.Value, len(attributes)+16),
	}
	op.agent, _ = ctx.Value(agentKey).(*agent)
	switch kind {
	case KindDatabase, KindMCPClient, KindMCPServer, KindFunction:
	default:
		op.Set(semconv.GenAIOperationNameKey.String(operation))
	}
	if op.agent != nil {
		op.Set(semconv.GenAIConversationID(op.agent.conversation))
	}
	op.Set(attributes...)
	name := operation
	if target != "" {
		name += " " + target
	}
	// What is known now can decide whether the span is sampled. Content is not for that.
	initial := make([]attribute.KeyValue, 0, len(op.attributes))
	for key, value := range op.attributes {
		if !content[key] {
			initial = append(initial, attribute.KeyValue{Key: key, Value: value})
		}
	}
	op.started = time.Now()
	if tool, ok := ctx.Value(toolKey).(*Operation); ok && kind == KindMCPClient && target != "" &&
		tool.text(semconv.GenAIToolNameKey) == target {
		// The conventions want one span for a tool, so the one there is gets described.
		op.ctx, op.span, op.joined = ctx, tool.span, true
		return op
	}
	if span := nativeSpan(ctx, kind, operation); span != nil {
		span.SetName(name)
		op.ctx, op.span, op.joined, op.native = ctx, span, true, true
	} else {
		op.ctx, op.span = settings.Tracer.Start(ctx, name, trace.WithSpanKind(kind.spanKind()),
			trace.WithTimestamp(op.started), trace.WithAttributes(initial...))
	}
	switch kind {
	case KindInference:
		if op.agent != nil {
			op.agent.modelCalls.Add(1)
		}
	case KindTool:
		op.ctx = context.WithValue(op.ctx, toolKey, op)
		if op.agent != nil {
			op.agent.toolCalls.Add(1)
			if op.agent.name != "" {
				op.Set(semconv.GenAIAgentName(op.agent.name))
			}
		}
	case KindAgent, KindWorkflow:
		if op.agent == nil {
			op.Set(AgentInvocationRoot.Bool(true))
		}
		op.agent = &agent{
			name: op.text(semconv.GenAIAgentNameKey), conversation: op.text(semconv.GenAIConversationIDKey),
		}
		op.ctx = context.WithValue(op.ctx, agentKey, op.agent)
	}
	return op
}

// nativeSpan finds the span that a client made for the same call, as Anthropic's does. Two
// would count its tokens twice, so that one gets what it lacks.
func nativeSpan(ctx context.Context, kind Kind, operation string) trace.Span {
	if kind.spanKind() != trace.SpanKindClient || kind == KindDatabase || kind == KindMCPClient {
		return nil
	}
	span := trace.SpanFromContext(ctx)
	known, ok := span.(sdktrace.ReadOnlySpan)
	if !ok || !span.IsRecording() || known.SpanKind() != trace.SpanKindClient ||
		known.InstrumentationScope().Name == ScopeName {
		return nil
	}
	for _, item := range known.Attributes() {
		if item.Key == semconv.GenAIOperationNameKey && item.Value.AsString() == operation {
			return span
		}
	}
	return nil
}

// Kind tells what the operation is.
func (o *Operation) Kind() Kind { return o.kind }

// Context has the operation's span in it, for what happens inside.
func (o *Operation) Context() context.Context { return o.ctx }

// Set records attributes, leaving out those with no value.
func (o *Operation) Set(attributes ...attribute.KeyValue) {
	if o == nil {
		return
	}
	for _, item := range attributes {
		switch item.Value.Type() {
		case attribute.STRING:
			if item.Value.AsString() == "" {
				continue
			}
		case attribute.STRINGSLICE:
			if len(item.Value.AsStringSlice()) == 0 {
				continue
			}
		case attribute.EMPTY:
			continue
		}
		o.attributes[item.Key] = item.Value
	}
}

// SetToolResult records what a tool answered.
func (o *Operation) SetToolResult(result any) {
	o.Set(semconv.GenAIToolCallResultKey.String(Encode(asToolResult(result))))
}

// SetCost records a cost that token counts cannot give.
func (o *Operation) SetCost(cost *float64) {
	if cost != nil {
		o.Set(UsageCost.Float64(*cost))
	}
}

// Pricing gives the price list.
func (o *Operation) Pricing() *Pricing { return o.settings.Pricing }

// Describe records the request already now on a span that is not ours to end: its client
// ends it first when the app stops reading or the request fails.
func (o *Operation) Describe() {
	if o == nil || !o.native {
		return
	}
	o.setVersionHash()
	o.span.SetAttributes(o.final()...)
}

// Progress does the same with what a stream has said it will cost so far.
func (o *Operation) Progress() {
	if !o.native {
		return
	}
	o.setUsage(o.Usage)
	o.addCost(o.Usage)
	o.span.SetAttributes(append(o.final(), semconv.GenAIResponseFinishReasons("interrupted"))...)
	// It is counted anew at the end.
	delete(o.attributes, UsageCost)
}

// IsNative tells whether the span is the provider's client's own.
func (o *Operation) IsNative() bool { return o.native }

// Chunk notes that a piece of a streamed response came in that says something new.
func (o *Operation) Chunk(model string) {
	if o.kind == KindInference {
		o.Set(semconv.GenAIResponseModel(model))
	}
	now := time.Now()
	previous := o.lastChunk
	o.lastChunk = now
	instruments := o.settings.instruments
	if previous.IsZero() {
		seconds := now.Sub(o.started).Seconds()
		o.Set(semconv.GenAIResponseTimeToFirstChunk(seconds))
		o.chunkLabels = o.labels(callLabels)
		if o.kind == KindInference {
			instruments.firstChunk.Record(o.ctx, seconds, o.chunkLabels)
		}
	} else if o.kind == KindInference {
		instruments.nextChunk.Record(o.ctx, now.Sub(previous).Seconds(), o.chunkLabels)
	}
}

// Fail notes an error that came in an answer which otherwise went well.
func (o *Operation) Fail(kind, message string) {
	if o != nil {
		o.failure = Failure{Type: kind, Message: message}
	}
}

// Failure is an error with the type to record for it.
type Failure struct{ Type, Message string }

func (f Failure) Error() string { return f.Message }

// ErrorType names an error for error.type, which should have few different values.
func ErrorType(err error) string {
	var failure Failure
	switch {
	case errors.As(err, &failure):
		return failure.Type
	case errors.Is(err, context.Canceled):
		return "context.Canceled"
	case errors.Is(err, context.DeadlineExceeded):
		return "context.DeadlineExceeded"
	}
	// Wrapping says where an error came from. What it is lies beneath.
	for inner := errors.Unwrap(err); inner != nil; inner = errors.Unwrap(err) {
		err = inner
	}
	if name := reflect.TypeOf(err).String(); name != "*errors.errorString" {
		return name
	}
	return "_OTHER"
}

// End finishes the operation. Only the first call counts.
func (o *Operation) End(err error) {
	if o == nil {
		return
	}
	o.done.Do(func() { o.finish(err) })
}

func (o *Operation) finish(err error) {
	ended := time.Now()
	if err == nil {
		err = o.failure
	}
	if err != nil {
		o.Set(semconv.ErrorTypeKey.String(ErrorType(err)))
		o.Unfinished = "error"
		message := err.Error()
		if o.settings.Redactor != nil {
			message = o.settings.Redactor.Text(message)
		}
		if !o.joined {
			o.span.SetStatus(codes.Error, message)
		}
	}
	o.setFinishReasons()
	// The conventions want no estimates in the token metrics, so o.Usage stays as it is.
	usage, estimated := o.estimate()
	if estimated {
		o.Set(UsageEstimated.Bool(true))
	}
	o.setUsage(usage)
	if isModelCall(o.operation) || o.kind == KindAgent || o.kind == KindRemoteAgent {
		o.setVersionHash()
	}
	cost := o.addCost(usage)
	attributes := o.final()
	if o.native && !o.Answered {
		// The client may well try again, on the same span. It knows how that ends.
		attributes = slices.DeleteFunc(attributes, func(item attribute.KeyValue) bool {
			return item.Key == semconv.ErrorTypeKey
		})
	}
	o.span.SetAttributes(attributes...)
	o.recordMetrics(ended.Sub(o.started).Seconds(), cost)
	if !o.joined {
		o.span.End(trace.WithTimestamp(ended))
	}
}

func (o *Operation) setFinishReasons() {
	switch o.kind {
	case KindInference, KindRemoteAgent, KindFetch:
	default:
		o.Unfinished = ""
	}
	var reasons []string
	for index := range o.Output {
		message := &o.Output[index]
		if message.FinishReason == "" {
			message.FinishReason = o.Unfinished
		}
		if message.FinishReason != "" {
			reasons = append(reasons, message.FinishReason)
		}
	}
	if _, known := o.attributes[semconv.GenAIResponseFinishReasonsKey]; reasons == nil && !known && o.Unfinished != "" {
		reasons = []string{o.Unfinished}
	}
	o.Set(semconv.GenAIResponseFinishReasons(reasons...))
}

func (o *Operation) setUsage(usage Usage) {
	for _, item := range []struct {
		key    attribute.Key
		tokens *int64
	}{
		{semconv.GenAIUsageInputTokensKey, usage.Input},
		{semconv.GenAIUsageOutputTokensKey, usage.Output},
		{semconv.GenAIUsageCacheReadInputTokensKey, usage.CacheRead},
		{CacheWriteTokens, usage.CacheWrite},
		{semconv.GenAIUsageReasoningOutputTokensKey, usage.Reasoning},
	} {
		// The conventions want the parts of a total only when there are any.
		isTotal := item.key == semconv.GenAIUsageInputTokensKey || item.key == semconv.GenAIUsageOutputTokensKey
		if item.tokens != nil && (isTotal || *item.tokens != 0) {
			o.Set(item.key.Int64(*item.tokens))
		}
	}
}

func (o *Operation) setVersionHash() {
	definition := Definition{
		System: o.System, Tools: o.Tools, Model: o.text(semconv.GenAIRequestModelKey),
		Provider: o.text(semconv.GenAIProviderNameKey),
	}
	if len(definition.System) == 0 {
		// Instructions can be part of the chat history instead.
		for _, message := range o.Input {
			if message.Role == "system" || message.Role == "developer" {
				definition.System = append(definition.System, message.Parts...)
			}
		}
	}
	// Agents nothing is known about would all seem to be the same one.
	if len(definition.System) == 0 && len(definition.Tools) == 0 && definition.Model == "" {
		return
	}
	if value, ok := o.attributes[semconv.GenAIRequestTemperatureKey]; ok {
		number := value.AsFloat64()
		definition.Temperature = &number
	}
	if value, ok := o.attributes[semconv.GenAIRequestTopPKey]; ok {
		number := value.AsFloat64()
		definition.TopP = &number
	}
	if value, ok := o.attributes[semconv.GenAIRequestMaxTokensKey]; ok {
		number := value.AsInt64()
		definition.MaxTokens = &number
	}
	o.Set(AgentVersionHash.String(VersionHash(definition)))
}

func (o *Operation) text(key attribute.Key) string { return o.attributes[key].AsString() }

func (o *Operation) addCost(usage Usage) *float64 {
	var cost *float64
	if value, ok := o.attributes[UsageCost]; ok {
		// Images, speech and video are priced where they are recorded.
		number := value.AsFloat64()
		cost = &number
	} else if o.settings.Pricing != nil && (usage.Input != nil || usage.Output != nil) {
		models := []string{o.text(semconv.GenAIRequestModelKey), o.text(semconv.GenAIResponseModelKey)}
		if o.kind == KindEmbeddings {
			cost = o.settings.Pricing.Embedding(count(usage.Input), models...)
		} else if isModelCall(o.operation) {
			cost = o.settings.Pricing.Chat(usage, models...)
		}
	}
	if cost != nil {
		o.Set(UsageCost.Float64(*cost), UsageCostCurrency.String("USD"))
	}
	return cost
}

// final gives the attributes for the span: with the content, redacted and shortened as
// the app asked.
func (o *Operation) final() []attribute.KeyValue {
	if o.settings.CaptureContent {
		if len(o.System) > 0 {
			o.Set(semconv.GenAISystemInstructionsKey.String(Encode(o.System)))
		}
		if len(o.Input) > 0 {
			o.Set(semconv.GenAIInputMessagesKey.String(Encode(o.Input)))
		}
		if output := o.said(); len(output) > 0 {
			o.Set(semconv.GenAIOutputMessagesKey.String(Encode(output)))
		}
		if len(o.Tools) > 0 {
			o.Set(semconv.GenAIToolDefinitionsKey.String(Encode(o.Tools)))
		}
	}
	result := make([]attribute.KeyValue, 0, len(o.attributes))
	for key, value := range o.attributes {
		if content[key] && !o.settings.CaptureContent {
			continue
		}
		item := attribute.KeyValue{Key: key, Value: value}
		if o.settings.Redactor != nil {
			item = o.settings.Redactor.Attribute(item)
		}
		// Last, or it could cut a secret short and hide it from the redaction.
		if limit := o.settings.MaxContentLength; limit > 0 && content[key] && key != semconv.GenAIToolDefinitionsKey {
			item.Value = attribute.StringValue(mapJSON(item.Value.AsString(), func(value any) any {
				return truncate(value, limit)
			}))
		}
		result = append(result, item)
	}
	return result
}

// said leaves out answers with nothing in them.
func (o *Operation) said() []Message {
	for _, message := range o.Output {
		if len(message.Parts) > 0 {
			return o.Output
		}
	}
	return nil
}

func (o *Operation) labels(keys []attribute.Key) metric.MeasurementOption {
	return metric.WithAttributeSet(o.labelSet(keys))
}

func (o *Operation) labelSet(keys []attribute.Key) attribute.Set {
	labels := make([]attribute.KeyValue, 0, len(keys)+len(o.settings.MetricAttributes))
	labels = append(labels, o.settings.MetricAttributes...)
	for _, key := range keys {
		if value, ok := o.attributes[key]; ok {
			labels = append(labels, attribute.KeyValue{Key: key, Value: value})
		} else if key == semconv.GenAIAgentNameKey && o.agent != nil && o.agent.name != "" {
			labels = append(labels, semconv.GenAIAgentName(o.agent.name))
		}
	}
	return attribute.NewSet(labels...)
}

func (o *Operation) recordMetrics(seconds float64, cost *float64) {
	instruments := o.settings.instruments
	if timer, ok := instruments.timers[o.kind]; ok {
		timer.histogram.Record(o.ctx, seconds, o.labels(timer.labels))
	}
	switch o.kind {
	case KindInference:
		instruments.recordTokens(o.ctx, o.Usage, o.labelSet(callLabels))
	case KindEmbeddings:
		instruments.embeddingInput.Record(o.ctx, count(o.Usage.Input), o.labels(callLabels))
	case KindAgent:
		instruments.modelCalls.Record(o.ctx, o.agent.modelCalls.Load(), o.labels(agentCallLabels))
		instruments.toolCalls.Record(o.ctx, o.agent.toolCalls.Load(), o.labels(agentCallLabels))
	}
	if cost != nil {
		instruments.cost.Record(o.ctx, *cost, o.labels(costLabels))
	}
}

// Guard keeps a mistake in what records from reaching the app. Defer it.
func Guard() {
	if problem := recover(); problem != nil {
		report(fmt.Errorf("%v", problem))
	}
}
