package openlit

import (
	"context"

	"go.opentelemetry.io/otel/attribute"
	semconv "go.opentelemetry.io/otel/semconv/v1.41.0"

	"github.com/openlit/openlit/sdk/go/internal/genai"
)

// Span is a piece of the app's own work in progress. Give the context that came with it
// to what happens inside, and End it.
type Span struct{ op *genai.Operation }

func start(ctx context.Context, op *genai.Operation) (context.Context, *Span) {
	if op == nil {
		return ctx, &Span{}
	}
	return op.Context(), &Span{op: op}
}

// StartTrace records any piece of code.
//
//	ctx, span := openlit.StartTrace(ctx, "answer")
//	defer func() { span.End(err) }()
func StartTrace(ctx context.Context, name string) (context.Context, *Span) {
	return start(ctx, genai.Start(ctx, genai.KindFunction, name, ""))
}

// Trace runs a function, and records it with what it gives.
//
//	answer, err := openlit.Trace(ctx, "answer", func(ctx context.Context) (string, error) { ... })
func Trace[T any](ctx context.Context, name string, function func(context.Context) (T, error)) (result T, err error) {
	ctx, span := StartTrace(ctx, name)
	defer span.finish(&err)
	result, err = function(ctx)
	if err == nil {
		span.SetOutput(result)
	}
	return result, err
}

// Agent describes an agent to StartAgent. Only what is known needs to be set.
type Agent struct {
	Name, ID, Description, Version string
	// Provider and Model are those it calls by default.
	Provider, Model string
	// System is what the agent is told to be.
	System string
	// Session is the id of the conversation. Calls inside the agent have it too.
	Session string
}

// StartAgent records one run of an agent. Model calls and tools inside it are counted,
// and their metrics have its name.
func StartAgent(ctx context.Context, agent Agent) (context.Context, *Span) {
	op := genai.Start(ctx, genai.KindAgent, genai.InvokeAgent, agent.Name,
		semconv.GenAIAgentName(agent.Name), semconv.GenAIAgentID(agent.ID),
		semconv.GenAIAgentDescription(agent.Description), semconv.GenAIAgentVersion(agent.Version),
		semconv.GenAIProviderNameKey.String(agent.Provider), semconv.GenAIRequestModel(agent.Model),
		semconv.GenAIConversationID(agent.Session),
	)
	if op != nil && agent.System != "" {
		op.System = []genai.Part{genai.Text(agent.System)}
	}
	return start(ctx, op)
}

// StartWorkflow records several agents or steps that work together.
func StartWorkflow(ctx context.Context, name string) (context.Context, *Span) {
	return start(ctx, genai.Start(ctx, genai.KindWorkflow, genai.InvokeWorkflow, name, semconv.GenAIAgentName(name)))
}

// Tool describes a tool call to StartTool.
type Tool struct {
	Name, Description string
	// CallID is what the model called it with.
	CallID string
	// Arguments are text, or anything that can be written as JSON.
	Arguments any
}

// StartTool records a tool that a model asked for.
func StartTool(ctx context.Context, tool Tool) (context.Context, *Span) {
	ctx, span := start(ctx, genai.Start(ctx, genai.KindTool, genai.ExecuteTool, tool.Name,
		semconv.GenAIToolName(tool.Name), semconv.GenAIToolDescription(tool.Description),
		semconv.GenAIToolCallID(tool.CallID), semconv.GenAIToolType("function"),
	))
	span.set(semconv.GenAIToolCallArgumentsKey, tool.Arguments)
	return ctx, span
}

// SetInput records what the work was given: text, or anything that can be written as JSON.
func (s *Span) SetInput(input any) {
	switch s.kind() {
	case genai.KindAgent, genai.KindWorkflow:
		s.op.Input = genai.User(genai.AsText(input))
	case genai.KindTool:
		s.set(semconv.GenAIToolCallArgumentsKey, input)
	case genai.KindFunction:
		s.set(genai.FunctionArgs, input)
	}
}

// SetOutput records what came of it.
func (s *Span) SetOutput(output any) {
	switch s.kind() {
	case genai.KindAgent, genai.KindWorkflow:
		s.op.Output = []genai.Message{{
			Role: "assistant", Parts: []genai.Part{genai.Text(genai.AsText(output))},
		}}
	case genai.KindTool:
		s.op.SetToolResult(output)
	case genai.KindRetrieval:
		s.set(semconv.GenAIRetrievalDocumentsKey, output)
	case genai.KindFunction:
		s.set(genai.FunctionResult, output)
	}
}

// SetAttributes adds your own attributes to the span.
func (s *Span) SetAttributes(attributes ...attribute.KeyValue) {
	if s != nil {
		s.op.Set(attributes...)
	}
}

// End finishes the span. Pass it the error, if the work failed.
func (s *Span) End(err error) {
	if s != nil {
		s.op.End(err)
	}
}

// finish ends a span also when the app panics, which it leaves to go on.
func (s *Span) finish(err *error) {
	if problem := recover(); problem != nil {
		s.End(genai.Failure{Type: "panic", Message: genai.AsText(problem)})
		panic(problem)
	}
	s.End(*err)
}

func (s *Span) kind() genai.Kind {
	if s == nil || s.op == nil {
		return -1
	}
	return s.op.Kind()
}

func (s *Span) set(key attribute.Key, value any) {
	if s != nil && s.op != nil && value != nil {
		s.op.Set(key.String(genai.AsText(value)))
	}
}

// Retrieval describes a search for documents to StartRetrieval.
type Retrieval struct {
	// Provider is who searches, and Source what is searched, such as an index.
	Provider, Source string
	Query            string
	// TopK is how many documents are asked for.
	TopK int
}

// Document is one that a search found.
type Document struct {
	ID string `json:"id,omitempty"`
	// Score is nil if the search gave none.
	Score *float64 `json:"score,omitempty"`
}

// StartRetrieval records a search for documents. Pass what it finds, as []Document, to
// SetOutput.
func StartRetrieval(ctx context.Context, retrieval Retrieval) (context.Context, *Span) {
	attributes := []attribute.KeyValue{
		semconv.GenAIProviderNameKey.String(retrieval.Provider), semconv.GenAIDataSourceID(retrieval.Source),
		semconv.GenAIRetrievalQueryText(retrieval.Query),
	}
	if retrieval.TopK > 0 {
		attributes = append(attributes, genai.RetrievalTopK.Int(retrieval.TopK))
	}
	return start(ctx, genai.Start(ctx, genai.KindRetrieval, genai.Retrieval, "", attributes...))
}

// CallableTool is what agent frameworks for Go, such as LangChainGo, take as a tool.
type CallableTool interface {
	Name() string
	Description() string
	Call(ctx context.Context, input string) (string, error)
}

// WrapTool records each call of a tool. The result can be used in its place.
func WrapTool(tool CallableTool) CallableTool { return recordedTool{tool} }

type recordedTool struct{ CallableTool }

func (t recordedTool) Call(ctx context.Context, input string) (output string, err error) {
	ctx, span := StartTool(ctx, Tool{Name: t.Name(), Description: t.Description(), Arguments: input})
	defer span.finish(&err)
	output, err = t.CallableTool.Call(ctx, input)
	if err == nil {
		span.SetOutput(output)
	}
	return output, err
}
