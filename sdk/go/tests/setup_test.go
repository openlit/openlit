package tests

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/propagation"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"

	openlit "github.com/openlit/openlit/sdk/go"
)

// spans has everything recorded, in the order it ended.
var spans = tracetest.NewSpanRecorder()

func TestMain(m *testing.M) {
	otel.SetTracerProvider(sdktrace.NewTracerProvider(sdktrace.WithSpanProcessor(spans)))
	otel.SetTextMapPropagator(propagation.TraceContext{})
	m.Run()
}

// start records from here to the end of a test.
func start(t *testing.T, config openlit.Config) {
	t.Helper()
	config.DisableMetrics, config.DisablePricingFetch = true, true
	// The HTTP requests below the calls have a test of their own.
	config.DisabledInstrumentors = append(config.DisabledInstrumentors, "http")
	if err := openlit.Init(config); err != nil {
		t.Fatal(err)
	}
	spans.Reset()
	t.Cleanup(func() { _ = openlit.Shutdown(context.Background()) })
}

// answering gives an HTTP client whose every request gets the same answer.
func answering(contentType, body string) *http.Client {
	return &http.Client{Transport: openlit.Transport(answer{contentType, body})}
}

type answer struct{ contentType, body string }

func (a answer) RoundTrip(request *http.Request) (*http.Response, error) {
	if request.Body != nil {
		_, _ = io.Copy(io.Discard, request.Body)
		_ = request.Body.Close()
	}
	return &http.Response{
		StatusCode: http.StatusOK, Status: "200 OK", Proto: "HTTP/1.1", ProtoMajor: 1, ProtoMinor: 1,
		Header: http.Header{"Content-Type": {a.contentType}},
		Body:   io.NopCloser(strings.NewReader(a.body)), Request: request,
	}, nil
}

func encode(t *testing.T, value any) string {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(encoded)
}

// attributes gives those of a span as JSON has them, with those that hold JSON decoded.
func attributes(t *testing.T, span sdktrace.ReadOnlySpan) map[string]any {
	t.Helper()
	found := map[string]any{}
	for _, item := range span.Attributes() {
		var value any
		if err := json.Unmarshal([]byte(encode(t, item.Value.AsInterface())), &value); err != nil {
			t.Fatal(err)
		}
		if text, ok := value.(string); ok && (strings.HasPrefix(text, "{") || strings.HasPrefix(text, "[")) {
			_ = json.Unmarshal([]byte(text), &value)
		}
		found[string(item.Key)] = value
	}
	return found
}

// expect compares some of a span's attributes.
func expect(t *testing.T, span sdktrace.ReadOnlySpan, name string, want map[string]any) {
	t.Helper()
	if span.Name() != name {
		t.Errorf("got the name %q, want %q", span.Name(), name)
	}
	got := attributes(t, span)
	for key, value := range want {
		if !reflect.DeepEqual(got[key], value) {
			t.Errorf("%s\ngot  %s\nwant %s", key, encode(t, got[key]), encode(t, value))
		}
	}
}

// only gives the one span there should be.
func only(t *testing.T) sdktrace.ReadOnlySpan {
	t.Helper()
	ended := spans.Ended()
	if len(ended) != 1 {
		t.Fatalf("got %d spans, want 1", len(ended))
	}
	return ended[0]
}

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
