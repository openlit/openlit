package wire

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"reflect"
	"strings"
	"testing"

	"go.opentelemetry.io/otel/metric/noop"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"

	"github.com/openlit/openlit/sdk/go/internal/genai"
)

// record starts recording into memory.
func record(t *testing.T, prices genai.PriceTable, change ...func(*genai.Settings)) *tracetest.SpanRecorder {
	t.Helper()
	spans := tracetest.NewSpanRecorder()
	settings := &genai.Settings{
		Tracer:  sdktrace.NewTracerProvider(sdktrace.WithSpanProcessor(spans)).Tracer(genai.ScopeName),
		Meter:   noop.Meter{},
		Pricing: &genai.Pricing{}, CaptureContent: true,
		// These tests look at the spans of the API calls.
		Skip: map[string]bool{"http": true},
	}
	settings.Pricing.Set(prices)
	for _, apply := range change {
		apply(settings)
	}
	if err := genai.Configure(settings); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = genai.Configure(nil) })
	return spans
}

// reply is a server's answer, given without a server.
type reply struct {
	status      int
	contentType string
	body        string
	// sent is the request it got.
	sent     *http.Request
	sentBody string
}

func (r *reply) RoundTrip(request *http.Request) (*http.Response, error) {
	r.sent = request
	if request.Body != nil {
		data, _ := io.ReadAll(request.Body)
		r.sentBody = string(data)
	}
	if r.status == 0 {
		r.status = http.StatusOK
	}
	return &http.Response{
		StatusCode: r.status, Header: http.Header{"Content-Type": {r.contentType}},
		Body: io.NopCloser(strings.NewReader(r.body)), Request: request,
	}, nil
}

// send posts a body and reads the whole answer.
func send(t *testing.T, server *reply, method, url string, body any) string {
	t.Helper()
	encoded := []byte(genai.Encode(body))
	request, err := http.NewRequestWithContext(context.Background(), method, url, bytes.NewReader(encoded))
	if err != nil {
		t.Fatal(err)
	}
	response, err := (&Transport{Base: server}).RoundTrip(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	data, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != server.body {
		t.Errorf("the app got %q", data)
	}
	if server.sentBody != string(encoded) {
		t.Errorf("the server got %q", server.sentBody)
	}
	return string(data)
}

func eventStream(events []any) *reply {
	var body strings.Builder
	for _, event := range events {
		body.WriteString("data: " + genai.Encode(event) + "\n\n")
	}
	return &reply{contentType: "text/event-stream; charset=utf-8", body: body.String() + "data: [DONE]\n\n"}
}

// recorded gives a span's attributes as JSON has them, with those that hold JSON decoded.
func recorded(span sdktrace.ReadOnlySpan) map[string]any {
	found := map[string]any{}
	for _, item := range span.Attributes() {
		var value any
		if json.Unmarshal([]byte(genai.Encode(item.Value.AsInterface())), &value) != nil {
			continue
		}
		if text, ok := value.(string); ok && strings.ContainsAny(text[:min(1, len(text))], "{[") {
			_ = json.Unmarshal([]byte(text), &value)
		}
		found[string(item.Key)] = value
	}
	return found
}

func compare(t *testing.T, got, want map[string]any) {
	t.Helper()
	for key, value := range want {
		if !reflect.DeepEqual(got[key], value) {
			t.Errorf("%s\ngot  %s\nwant %s", key, genai.Encode(got[key]), genai.Encode(value))
		}
	}
	for key, value := range got {
		if _, ok := want[key]; !ok {
			t.Errorf("%s was not expected: %s", key, genai.Encode(value))
		}
	}
}

// TestSharedCalls runs the cases every OpenLIT SDK has to agree on.
func TestSharedCalls(t *testing.T) {
	var shared struct {
		Prices genai.PriceTable
		Cases  []struct {
			Name, Kind string
			Request    map[string]any
			Response   any
			Chunks     []any
			Expected   struct {
				Name       string
				Attributes map[string]any
			}
		}
	}
	data, err := os.ReadFile("../../../shared/cases/calls.json")
	if err == nil {
		err = json.Unmarshal(data, &shared)
	}
	if err != nil {
		t.Fatal(err)
	}
	paths := map[string]string{
		"chat": "chat/completions", "text_completion": "completions", "embeddings": "embeddings",
		"remote_agent": "agents/completions", "speech": "audio/speech", "transcript": "audio/transcriptions",
		"image": "images/generations",
	}
	before := providers
	providers = append(providers, struct{ host, name string }{"acme.test", "acme"})
	defer func() { providers = before }()
	for _, item := range shared.Cases {
		t.Run(item.Name, func(t *testing.T) {
			spans := record(t, shared.Prices)
			server := &reply{contentType: "application/json", body: genai.Encode(item.Response)}
			if item.Chunks != nil {
				server = eventStream(item.Chunks)
				item.Request["stream"] = true
			}
			send(t, server, http.MethodPost, "https://api.acme.test/v1/"+paths[item.Kind], item.Request)
			ended := spans.Ended()
			if len(ended) != 1 {
				t.Fatalf("%d spans", len(ended))
			}
			if ended[0].Name() != item.Expected.Name {
				t.Errorf("got %q, want %q", ended[0].Name(), item.Expected.Name)
			}
			got := recorded(ended[0])
			if _, ok := item.Expected.Attributes["gen_ai.response.time_to_first_chunk"]; !ok {
				delete(got, "gen_ai.response.time_to_first_chunk")
			}
			compare(t, got, item.Expected.Attributes)
		})
	}
}
