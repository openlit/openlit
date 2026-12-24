package openlit

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"

	"go.opentelemetry.io/otel/attribute"
	collectormetrics "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
	collectortraces "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
	"google.golang.org/protobuf/proto"
)

// backend is a server that takes OTLP, and answers as a model provider on other paths.
type backend struct {
	*httptest.Server
	sync.Mutex
	resource map[string]any
	spans    []*tracepb.Span
	metrics  map[string][]map[string]any
	headers  http.Header
}

func newBackend(t *testing.T) *backend {
	t.Helper()
	server := &backend{metrics: map[string][]map[string]any{}}
	server.Server = httptest.NewServer(http.HandlerFunc(server.serve))
	t.Cleanup(server.Close)
	return server
}

func (b *backend) serve(writer http.ResponseWriter, request *http.Request) {
	data, _ := io.ReadAll(request.Body)
	b.Lock()
	defer b.Unlock()
	switch request.URL.Path {
	case "/v1/traces":
		b.headers = request.Header
		var sent collectortraces.ExportTraceServiceRequest
		_ = proto.Unmarshal(data, &sent)
		for _, resource := range sent.ResourceSpans {
			b.resource = values(resource.Resource.Attributes)
			for _, scope := range resource.ScopeSpans {
				b.spans = append(b.spans, scope.Spans...)
			}
		}
	case "/v1/metrics":
		var sent collectormetrics.ExportMetricsServiceRequest
		_ = proto.Unmarshal(data, &sent)
		for _, resource := range sent.ResourceMetrics {
			for _, scope := range resource.ScopeMetrics {
				for _, metric := range scope.Metrics {
					for _, point := range metric.GetHistogram().GetDataPoints() {
						b.metrics[metric.Name] = append(b.metrics[metric.Name], values(point.Attributes))
					}
					for _, point := range slices.Concat(metric.GetSum().GetDataPoints(), metric.GetGauge().GetDataPoints()) {
						b.metrics[metric.Name] = append(b.metrics[metric.Name], values(point.Attributes))
					}
				}
			}
		}
	case "/v1/chat/completions":
		writer.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(writer, `{"id":"r1","model":"gpt-4o","choices":[{"message":{"role":"assistant",
			"content":"Mail ada@example.com"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}`)
	}
}

func values(attributes []*commonpb.KeyValue) map[string]any {
	found := map[string]any{}
	for _, item := range attributes {
		switch value := item.Value.Value.(type) {
		case *commonpb.AnyValue_StringValue:
			found[item.Key] = value.StringValue
		case *commonpb.AnyValue_IntValue:
			found[item.Key] = value.IntValue
		case *commonpb.AnyValue_DoubleValue:
			found[item.Key] = value.DoubleValue
		case *commonpb.AnyValue_BoolValue:
			found[item.Key] = value.BoolValue
		default:
			encoded, _ := json.Marshal(value)
			found[item.Key] = string(encoded)
		}
	}
	return found
}

func (b *backend) named(t *testing.T, name string) *tracepb.Span {
	t.Helper()
	b.Lock()
	defer b.Unlock()
	var found *tracepb.Span
	for _, span := range b.spans {
		if span.Name == name {
			if found != nil {
				t.Fatalf("%q was recorded twice", name)
			}
			found = span
		}
	}
	if found == nil {
		t.Fatalf("%q was not recorded", name)
	}
	return found
}

func want(t *testing.T, got map[string]any, wanted map[string]any) {
	t.Helper()
	for key, value := range wanted {
		if got[key] != value {
			t.Errorf("%s: got %v, want %v", key, got[key], value)
		}
	}
}

// ask calls the model, as the client of a provider would.
func ask(t *testing.T, ctx context.Context, client *http.Client, address string) {
	t.Helper()
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, address+"/v1/chat/completions",
		strings.NewReader(`{"model":"gpt-4o","messages":[{"role":"user","content":"I am bob@example.com"}]}`))
	if err != nil {
		t.Fatal(err)
	}
	response, err := client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, response.Body)
	_ = response.Body.Close()
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func TestAnAgentFromStartToBackend(t *testing.T) {
	server := newBackend(t)
	t.Setenv("OPENLIT_REDACT_CONTENT", "true")
	t.Setenv("OPENLIT_CUSTOM_ATTRIBUTES", `{"team":"search","tier":2}`)
	t.Setenv("OPENLIT_CUSTOM_METRICS_ATTRIBUTES", `{"region":"eu"}`)
	t.Setenv("OTEL_RESOURCE_ATTRIBUTES", "service.version=3,service.name=ignored")
	must(t, Init(Config{
		OTLPEndpoint: server.URL, OTLPHeaders: map[string]string{"Authorization": "Bearer x"},
		ServiceName: "support", Environment: "production", DisablePricingFetch: true,
		ResourceAttributes: []attribute.KeyValue{attribute.String("telemetry.distro.name", "openlit-cli")},
	}))

	ctx := WithAttributes(WithSession(context.Background(), "s1"), attribute.String("user", "u1"))
	ctx, agent := StartAgent(ctx, Agent{Name: "helper", Provider: "openai", Model: "gpt-4o"})
	agent.SetInput("Hello")
	ask(t, ctx, HTTPClient(), server.URL)
	inside, tool := StartTool(ctx, Tool{Name: "weather", CallID: "c1", Arguments: map[string]string{"city": "Paris"}})
	_, err := Trace(inside, "look up", func(context.Context) (int, error) { return 0, errors.New("no network") })
	tool.End(err)
	agent.SetOutput("Bye")
	agent.End(nil)
	inFlow, flow := StartWorkflow(ctx, "triage")
	_, search := StartRetrieval(inFlow, Retrieval{Source: "manuals", Query: "bikes"})
	search.SetOutput([]Document{{ID: "d1", Score: new(0.0)}, {ID: "d2"}})
	search.End(nil)
	flow.End(nil)
	must(t, Shutdown(context.Background()))

	found := server.named(t, "retrieval")
	want(t, values(found.Attributes), map[string]any{"gen_ai.retrieval.documents": `[{"id":"d1","score":0},{"id":"d2"}]`})
	if found.Kind != tracepb.Span_SPAN_KIND_INTERNAL {
		t.Errorf("a retrieval is of kind %v", found.Kind)
	}
	want(t, values(server.named(t, "invoke_workflow triage").Attributes), map[string]any{"gen_ai.agent.name": "triage"})
	want(t, server.metrics["gen_ai.client.inference.duration"][0], map[string]any{"gen_ai.agent.name": "helper"})
	want(t, server.resource, map[string]any{
		"service.name": "support", "service.version": "3", "deployment.environment.name": "production",
		"telemetry.distro.name": "openlit-cli", "telemetry.distro.version": Version, "telemetry.sdk.language": "go",
	})
	if server.headers.Get("Authorization") != "Bearer x" {
		t.Error("the headers were not sent")
	}
	root := server.named(t, "invoke_agent helper")
	chat, called := server.named(t, "chat gpt-4o"), server.named(t, "execute_tool weather")
	step := server.named(t, "look up")
	for _, child := range []*tracepb.Span{chat, called} {
		if string(child.ParentSpanId) != string(root.SpanId) {
			t.Errorf("%s is not inside the agent", child.Name)
		}
	}
	if string(step.ParentSpanId) != string(called.SpanId) || step.Status.Code != tracepb.Status_STATUS_CODE_ERROR {
		t.Error("the step is not inside the tool, or did not fail")
	}
	for _, span := range server.spans {
		want(t, values(span.Attributes), map[string]any{
			"team": "search", "tier": int64(2), "user": "u1", "gen_ai.conversation.id": "s1",
		})
	}
	got := values(chat.Attributes)
	want(t, got, map[string]any{
		"gen_ai.usage.input_tokens": int64(10), "gen_ai.usage.output_tokens": int64(5), "gen_ai.usage.cost.currency": "USD",
	})
	if cost, _ := got["gen_ai.usage.cost"].(float64); cost <= 0 {
		t.Errorf("got the cost %v", got["gen_ai.usage.cost"])
	}
	if said := got["gen_ai.input.messages"].(string) + got["gen_ai.output.messages"].(string); strings.Contains(said, "example.com") {
		t.Errorf("not redacted: %s", said)
	}
	if _, repeated := values(root.Attributes)["gen_ai.usage.cost"]; repeated {
		t.Error("the agent repeats the cost of its model calls")
	}
	for _, name := range []string{"gen_ai.client.inference.usage.input_tokens", "gen_ai.client.inference.duration", "gen_ai.usage.cost"} {
		if len(server.metrics[name]) == 0 {
			t.Errorf("%s was not recorded, only %v", name, slices.Collect(func(yield func(string) bool) {
				for known := range server.metrics {
					if !yield(known) {
						return
					}
				}
			}))
			continue
		}
		want(t, server.metrics[name][0], map[string]any{"region": "eu"})
		if _, ok := server.metrics[name][0]["user"]; ok {
			t.Error("a metric has an attribute of a span")
		}
	}
}

func TestStartingAgain(t *testing.T) {
	first, second := newBackend(t), newBackend(t)
	for _, server := range []*backend{first, second} {
		must(t, Init(Config{OTLPEndpoint: server.URL, DisablePricingFetch: true}))
		ask(t, context.Background(), HTTPClient(), server.URL)
		must(t, Flush(context.Background()))
		must(t, Shutdown(context.Background()))
		server.named(t, "chat gpt-4o")
	}
}

func TestNothingIsRecordedWhenStopped(t *testing.T) {
	server := newBackend(t)
	ask(t, context.Background(), HTTPClient(), server.URL)
	ctx, span := StartAgent(context.Background(), Agent{Name: "helper"})
	span.SetInput("x")
	span.SetOutput("y")
	span.SetAttributes(attribute.Bool("z", true))
	span.End(nil)
	if ctx == nil || len(server.spans) > 0 {
		t.Error("something was recorded")
	}
	if got, err := Trace(ctx, "still runs", func(context.Context) (int, error) { return 1, nil }); got != 1 || err != nil {
		t.Error("Trace did not run the function")
	}
}

func TestSwitchedOffForAll(t *testing.T) {
	t.Setenv("OTEL_SDK_DISABLED", "true")
	must(t, Init(Config{}))
	if IsInitialized() {
		_ = Shutdown(context.Background())
		t.Error("started all the same")
	}
}

func TestLeftAlone(t *testing.T) {
	server := newBackend(t)
	t.Setenv("OPENLIT_DISABLED_INSTRUMENTORS", "openai,http")
	must(t, Init(Config{OTLPEndpoint: server.URL, DisablePricingFetch: true, DisableMetrics: true}))
	ask(t, context.Background(), HTTPClient(), server.URL)
	must(t, Shutdown(context.Background()))
	if len(server.spans) > 0 || len(server.metrics) > 0 {
		t.Error("a disabled provider was recorded")
	}
}

func TestDefaultTransport(t *testing.T) {
	server := newBackend(t)
	original := http.DefaultTransport
	must(t, Init(Config{OTLPEndpoint: server.URL, DisablePricingFetch: true, InstrumentDefaultTransport: true}))
	ask(t, context.Background(), http.DefaultClient, server.URL)
	ask(t, WithAttributes(context.Background()), HTTPClient(), server.URL)
	must(t, Shutdown(context.Background()))
	// Each is the call to the model, and its HTTP request.
	if len(server.spans) != 4 {
		t.Errorf("got %d spans for two calls", len(server.spans))
	}
	if http.DefaultTransport != original {
		t.Error("the default transport was not put back")
	}
}

func TestPanicsGoOn(t *testing.T) {
	server := newBackend(t)
	must(t, Init(Config{OTLPEndpoint: server.URL, DisablePricingFetch: true}))
	func() {
		defer func() {
			if recover() != "boom" {
				t.Error("the panic was swallowed")
			}
		}()
		_, _ = Trace(context.Background(), "falls over", func(context.Context) (int, error) { panic("boom") })
	}()
	must(t, Shutdown(context.Background()))
	if server.named(t, "falls over").Status.Code != tracepb.Status_STATUS_CODE_ERROR {
		t.Error("the span did not fail")
	}
}

func TestSettingsFromTheEnvironment(t *testing.T) {
	for name, value := range map[string]string{
		"OTEL_SERVICE_NAME": "svc", "OPENLIT_DISABLE_BATCH": "1", "OPENLIT_MAX_CONTENT_LENGTH": "20",
		"OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT": "false",
		"OPENLIT_REDACT_CONTENT":                     `{"order":"ORD-\\d+"}`,
		"OPENLIT_DISABLED_INSTRUMENTORS":             "bedrock, google_genai",
		"OPENLIT_CUSTOM_ATTRIBUTES":                  "not json",
	} {
		t.Setenv(name, value)
	}
	config := Config{}.fromEnvironment()
	if config.ServiceName != "svc" || !config.DisableBatch || config.MaxContentLength != 20 || !config.DisableMessageContent ||
		config.RedactPatterns["order"] != `ORD-\d+` || config.CustomAttributes != nil {
		t.Errorf("got %+v", config)
	}
	if skipped := config.skipped(); !skipped["aws.bedrock"] || !skipped["gcp.gemini"] {
		t.Errorf("got %v", skipped)
	}
	if got := (Config{ServiceName: "mine"}).fromEnvironment().ServiceName; got != "mine" {
		t.Errorf("the environment won over the app: %q", got)
	}
}

func TestWhereToSend(t *testing.T) {
	for endpoint, wanted := range map[string]string{
		"http://a:4318": "http://a:4318/v1/traces", "http://a:4318/": "http://a:4318/v1/traces", "a:4318": "http://a:4318/v1/traces",
		"http://a/otlp": "http://a/otlp/v1/traces",
	} {
		if got := (Config{OTLPEndpoint: endpoint}).address("TRACES", "/v1/traces", false); got != wanted {
			t.Errorf("%s: got %s, want %s", endpoint, got, wanted)
		}
	}
	t.Setenv("OTEL_TRACES_EXPORTER", "none")
	if got := (Config{}).exporters("TRACES"); len(got) != 0 {
		t.Errorf("got %v", got)
	}
}

func TestEnvironmentName(t *testing.T) {
	t.Setenv("OTEL_RESOURCE_ATTRIBUTES", "deployment.environment.name=staging")
	described, err := Config{}.describe(context.Background())
	must(t, err)
	if value, _ := described.Set().Value("deployment.environment.name"); value.AsString() != "staging" {
		t.Errorf("got %q", value.AsString())
	}
}
