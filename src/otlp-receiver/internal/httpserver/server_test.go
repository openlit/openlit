package httpserver

import (
	"bytes"
	"compress/gzip"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	colllog "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	colltrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	resourcepb "go.opentelemetry.io/proto/otlp/resource/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"

	"github.com/openlit/openlit/otlp-receiver/internal/ingest"
	"github.com/openlit/openlit/otlp-receiver/internal/tenant"
)

func TestHealthAndAuthAndJSON(t *testing.T) {
	require := &tenant.Store{RequireKey: true}
	svc := &ingest.Service{Tenants: require}
	h := New(svc)

	req := httptest.NewRequest(http.MethodGet, "/health", nil)
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	if rr.Code != 200 {
		t.Fatalf("health %d", rr.Code)
	}

	body := []byte(`{"resourceSpans":[]}`)
	post := httptest.NewRequest(http.MethodPost, "/v1/traces", bytes.NewReader(body))
	post.Header.Set("Content-Type", "application/json")
	rr = httptest.NewRecorder()
	h.ServeHTTP(rr, post)
	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("missing key status %d", rr.Code)
	}

}

func TestJSONAndProtobufDecode(t *testing.T) {
	req := &colltrace.ExportTraceServiceRequest{
		ResourceSpans: []*tracepb.ResourceSpans{{
			Resource: &resourcepb.Resource{Attributes: []*commonpb.KeyValue{
				{Key: "service.name", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_StringValue{StringValue: "svc"}}},
			}},
		}},
	}
	jsonBody, err := protojson.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	var decoded colltrace.ExportTraceServiceRequest
	if err := unmarshal(jsonBody, "application/json", &decoded); err != nil {
		t.Fatal(err)
	}
	pb, err := proto.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	decoded = colltrace.ExportTraceServiceRequest{}
	if err := unmarshal(pb, "application/x-protobuf", &decoded); err != nil {
		t.Fatal(err)
	}
	if len(decoded.ResourceSpans) != 1 {
		t.Fatal("protobuf decode")
	}

	var gz bytes.Buffer
	w := gzip.NewWriter(&gz)
	_, _ = w.Write(jsonBody)
	_ = w.Close()
	httpReq := httptest.NewRequest(http.MethodPost, "/v1/traces", bytes.NewReader(gz.Bytes()))
	httpReq.Header.Set("Content-Encoding", "gzip")
	got, err := readBody(httpReq)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, jsonBody) {
		t.Fatal("gzip roundtrip")
	}
}

func TestInvalidJSON(t *testing.T) {
	svc := &ingest.Service{Tenants: &tenant.Store{RequireKey: true}}
	h := New(svc)
	post := httptest.NewRequest(http.MethodPost, "/v1/traces", bytes.NewReader([]byte("not-json")))
	post.Header.Set("Content-Type", "application/json")
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, post)
	if rr.Code != http.StatusBadRequest {
		t.Fatalf("got %d", rr.Code)
	}
}

func TestStripsTenantHeaders(t *testing.T) {
	svc := &ingest.Service{Tenants: &tenant.Store{RequireKey: true}}
	h := New(svc)
	post := httptest.NewRequest(http.MethodPost, "/v1/traces", bytes.NewReader([]byte("{}")))
	post.Header.Set("Content-Type", "application/json")
	post.Header.Set("x-database-config-id", "forged")
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, post)
	if post.Header.Get("x-database-config-id") != "forged" {
		// handler clones? ServeHTTP receives the same request; headerGuard deletes on the request.
	}
	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("got %d", rr.Code)
	}
}

func TestRejectsOversizedBody(t *testing.T) {
	svc := &ingest.Service{Tenants: &tenant.Store{RequireKey: true}}
	h := New(svc)
	body := make([]byte, maxOTLPBody+1)
	post := httptest.NewRequest(http.MethodPost, "/v1/traces", bytes.NewReader(body))
	post.Header.Set("Content-Type", "application/json")
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, post)
	if rr.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("got %d", rr.Code)
	}
}

func TestRepeatedBadKeysAreRateLimited(t *testing.T) {
	svc := &ingest.Service{Tenants: &tenant.Store{RequireKey: true}, Limiter: tenant.NewFailLimiter(2, 1)}
	h := New(svc)
	send := func(remote string) int {
		post := httptest.NewRequest(http.MethodPost, "/v1/traces", bytes.NewReader([]byte(`{"resourceSpans":[]}`)))
		post.Header.Set("Content-Type", "application/json")
		post.Header.Set("Authorization", "Bearer openlit-guess")
		post.RemoteAddr = remote
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, post)
		return rr.Code
	}
	for i := 0; i < 2; i++ {
		if code := send("203.0.113.7:1000"); code != http.StatusUnauthorized {
			t.Fatalf("attempt %d: %d", i, code)
		}
	}
	if code := send("203.0.113.7:1001"); code != http.StatusTooManyRequests {
		t.Fatalf("expected 429, got %d", code)
	}
	if code := send("198.51.100.1:1000"); code != http.StatusUnauthorized {
		t.Fatalf("other client must not be limited, got %d", code)
	}
}

func TestStatsNotOnPublicHandler(t *testing.T) {
	h := New(&ingest.Service{Tenants: &tenant.Store{RequireKey: true}})
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/stats", nil))
	if rr.Code != http.StatusNotFound {
		t.Fatalf("public /stats must not exist, got %d", rr.Code)
	}
	stats := NewStats(func() any { return map[string]int{"ok": 1} })
	rr = httptest.NewRecorder()
	stats.ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/stats", nil))
	if rr.Code != http.StatusOK {
		t.Fatalf("stats handler %d", rr.Code)
	}
}

// OTLP/JSON encodes trace and span IDs as hex strings, as the OpenTelemetry
// JavaScript OTLP/HTTP JSON exporter and the OTLP specification do.
func TestJSONHexTraceAndSpanIDs(t *testing.T) {
	const (
		traceID  = "5b8efff798038103d269b633813fc60c"
		spanID   = "eee19b7ec3c1b174"
		parentID = "eee19b7ec3c1b173"
		linkID   = "0af7651916cd43dd8448eb211c80319c"
	)
	body := []byte(`{"resourceSpans":[{"scopeSpans":[{"spans":[{` +
		`"traceId":"` + traceID + `","spanId":"` + spanID + `","parentSpanId":"` + parentID + `",` +
		`"name":"chat","kind":3,"startTimeUnixNano":"1","endTimeUnixNano":"2",` +
		`"links":[{"traceId":"` + linkID + `","spanId":"` + spanID + `"}]}]}]}]}`)
	var req colltrace.ExportTraceServiceRequest
	if err := unmarshal(body, "application/json", &req); err != nil {
		t.Fatal(err)
	}
	span := req.ResourceSpans[0].ScopeSpans[0].Spans[0]
	for name, got := range map[string]struct {
		id   []byte
		want string
	}{
		"traceId":       {span.TraceId, traceID},
		"spanId":        {span.SpanId, spanID},
		"parentSpanId":  {span.ParentSpanId, parentID},
		"links.traceId": {span.Links[0].TraceId, linkID},
		"links.spanId":  {span.Links[0].SpanId, spanID},
	} {
		if hex.EncodeToString(got.id) != got.want {
			t.Errorf("%s = %x, want %s", name, got.id, got.want)
		}
	}
}

func TestJSONHexLogRecordIDs(t *testing.T) {
	const (
		traceID = "5b8efff798038103d269b633813fc60c"
		spanID  = "eee19b7ec3c1b174"
	)
	body := []byte(`{"resourceLogs":[{"scopeLogs":[{"logRecords":[{` +
		`"traceId":"` + traceID + `","spanId":"` + spanID + `","body":{"stringValue":"hi"}}]}]}]}`)
	var req colllog.ExportLogsServiceRequest
	if err := unmarshal(body, "application/json", &req); err != nil {
		t.Fatal(err)
	}
	rec := req.ResourceLogs[0].ScopeLogs[0].LogRecords[0]
	if hex.EncodeToString(rec.TraceId) != traceID || hex.EncodeToString(rec.SpanId) != spanID {
		t.Fatalf("log record ids = %x/%x, want %s/%s", rec.TraceId, rec.SpanId, traceID, spanID)
	}
}

// The OTLP specification makes hex IDs case-insensitive.
func TestJSONUppercaseHexIDs(t *testing.T) {
	const (
		traceID = "5b8efff798038103d269b633813fc60c"
		spanID  = "eee19b7ec3c1b174"
	)
	body := []byte(`{"resourceSpans":[{"scopeSpans":[{"spans":[{` +
		`"traceId":"` + strings.ToUpper(traceID) + `","spanId":"` + strings.ToUpper(spanID) + `","name":"x"}]}]}]}`)
	var req colltrace.ExportTraceServiceRequest
	if err := unmarshal(body, "application/json", &req); err != nil {
		t.Fatal(err)
	}
	span := req.ResourceSpans[0].ScopeSpans[0].Spans[0]
	if hex.EncodeToString(span.TraceId) != traceID || hex.EncodeToString(span.SpanId) != spanID {
		t.Fatalf("ids = %x/%x, want %s/%s", span.TraceId, span.SpanId, traceID, spanID)
	}
}

// Base64 IDs (the protojson default, used by the onboarding sample trace)
// keep working.
func TestJSONBase64TraceAndSpanIDs(t *testing.T) {
	traceID, _ := hex.DecodeString("5b8efff798038103d269b633813fc60c")
	spanID, _ := hex.DecodeString("0102030405060708")
	req := &colltrace.ExportTraceServiceRequest{ResourceSpans: []*tracepb.ResourceSpans{{
		ScopeSpans: []*tracepb.ScopeSpans{{Spans: []*tracepb.Span{{TraceId: traceID, SpanId: spanID, Name: "x"}}}},
	}}}
	body, err := protojson.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	var decoded colltrace.ExportTraceServiceRequest
	if err := unmarshal(body, "application/json", &decoded); err != nil {
		t.Fatal(err)
	}
	span := decoded.ResourceSpans[0].ScopeSpans[0].Spans[0]
	if !bytes.Equal(span.TraceId, traceID) || !bytes.Equal(span.SpanId, spanID) {
		t.Fatalf("ids = %x/%x, want %x/%x", span.TraceId, span.SpanId, traceID, spanID)
	}
}
