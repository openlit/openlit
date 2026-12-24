package openlitmcp

import (
	"context"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/propagation"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	"go.opentelemetry.io/otel/trace"

	openlit "github.com/openlit/openlit/sdk/go"
)

type place struct {
	City string `json:"city"`
}

func connect(t *testing.T) (*mcp.ClientSession, *tracetest.SpanRecorder) {
	t.Helper()
	spans := tracetest.NewSpanRecorder()
	otel.SetTracerProvider(sdktrace.NewTracerProvider(sdktrace.WithSpanProcessor(spans)))
	otel.SetTextMapPropagator(propagation.TraceContext{})
	if err := openlit.Init(openlit.Config{DisableMetrics: true, DisablePricingFetch: true}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = openlit.Shutdown(context.Background()) })

	server := mcp.NewServer(&mcp.Implementation{Name: "weather"}, nil)
	mcp.AddTool(server, &mcp.Tool{Name: "weather"}, func(_ context.Context, _ *mcp.CallToolRequest, place place) (*mcp.CallToolResult, any, error) {
		return &mcp.CallToolResult{
			IsError: place.City == "", Content: []mcp.Content{&mcp.TextContent{Text: "Sunny in " + place.City}},
		}, nil, nil
	})
	client := mcp.NewClient(&mcp.Implementation{Name: "app"}, nil)
	Instrument(server)
	Instrument(client)
	near, far := mcp.NewInMemoryTransports()
	ctx := context.Background()
	if _, err := server.Connect(ctx, far, nil); err != nil {
		t.Fatal(err)
	}
	session, err := client.Connect(ctx, near, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = session.Close() })
	return session, spans
}

func find(t *testing.T, spans *tracetest.SpanRecorder, name string, kind trace.SpanKind) (sdktrace.ReadOnlySpan, map[string]string) {
	t.Helper()
	for _, span := range spans.Ended() {
		if span.Name() == name && span.SpanKind() == kind {
			attributes := map[string]string{}
			for _, item := range span.Attributes() {
				attributes[string(item.Key)] = item.Value.String()
			}
			return span, attributes
		}
	}
	for _, span := range spans.Ended() {
		t.Log(span.Name(), span.SpanKind())
	}
	t.Fatalf("no %s span %q", kind, name)
	return nil, nil
}

func TestAToolCallIsOneTrace(t *testing.T) {
	session, spans := connect(t)
	params := &mcp.CallToolParams{Name: "weather", Arguments: map[string]any{"city": "Paris"}}
	if _, err := session.CallTool(context.Background(), params); err != nil {
		t.Fatal(err)
	}
	if params.GetMeta() != nil {
		t.Error("the app's parameters were changed")
	}
	client, asked := find(t, spans, "tools/call weather", trace.SpanKindClient)
	server, answered := find(t, spans, "tools/call weather", trace.SpanKindServer)
	if server.Parent().SpanID() != client.SpanContext().SpanID() || server.SpanContext().TraceID() != client.SpanContext().TraceID() {
		t.Error("the server is not inside the client's call")
	}
	for _, got := range []map[string]string{asked, answered} {
		for key, want := range map[string]string{
			"mcp.method.name": "tools/call", "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "weather",
			"gen_ai.tool.call.arguments": `{"city":"Paris"}`,
			"gen_ai.tool.call.result":    `{"parts":[{"content":"Sunny in Paris","type":"text"}]}`,
		} {
			if got[key] != want {
				t.Errorf("%s: got %q, want %q", key, got[key], want)
			}
		}
		if got["mcp.protocol.version"] == "" {
			t.Errorf("got %v", got)
		}
	}
	// A client learns the id only once the request is on its way.
	if answered["jsonrpc.request.id"] == "" {
		t.Errorf("got %v", answered)
	}
}

func TestAToolThatFails(t *testing.T) {
	session, spans := connect(t)
	if _, err := session.CallTool(context.Background(), &mcp.CallToolParams{Name: "weather", Arguments: place{}}); err != nil {
		t.Fatal(err)
	}
	span, got := find(t, spans, "tools/call weather", trace.SpanKindClient)
	if span.Status().Code != codes.Error || got["error.type"] == "" {
		t.Errorf("got %v, %v", span.Status(), got)
	}
	if _, err := session.GetPrompt(context.Background(), &mcp.GetPromptParams{Name: "none"}); err == nil {
		t.Fatal("no error")
	}
	span, got = find(t, spans, "prompts/get none", trace.SpanKindClient)
	if span.Status().Code != codes.Error || got["gen_ai.prompt.name"] != "none" || got["rpc.status_code"] == "" {
		t.Errorf("got %v, %v", span.Status(), got)
	}
	// It was the client that asked for what there is not. The server did well.
	span, got = find(t, spans, "prompts/get none", trace.SpanKindServer)
	if span.Status().Code == codes.Error || got["error.type"] != "" || got["rpc.status_code"] == "" {
		t.Errorf("got %v, %v", span.Status(), got)
	}
}

// An agent that calls its tools over MCP runs each of them once.
func TestInsideATool(t *testing.T) {
	session, spans := connect(t)
	ctx, tool := openlit.StartTool(context.Background(), openlit.Tool{Name: "weather", CallID: "c1"})
	if _, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "weather", Arguments: place{City: "Rome"}}); err != nil {
		t.Fatal(err)
	}
	tool.End(nil)
	for _, span := range spans.Ended() {
		if span.Name() == "tools/call weather" && span.SpanKind() == trace.SpanKindClient {
			t.Error("the call was recorded twice")
		}
	}
	span, got := find(t, spans, "execute_tool weather", trace.SpanKindInternal)
	server, _ := find(t, spans, "tools/call weather", trace.SpanKindServer)
	if got["mcp.method.name"] != "tools/call" || got["gen_ai.tool.call.id"] != "c1" || server.Parent().SpanID() != span.SpanContext().SpanID() {
		t.Errorf("got %v", got)
	}
}
