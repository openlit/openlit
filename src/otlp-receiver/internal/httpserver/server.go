package httpserver

import (
	"compress/gzip"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"strings"

	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"

	colllog "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	collmetric "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
	colltrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"

	"github.com/openlit/openlit/otlp-receiver/internal/ingest"
	"github.com/openlit/openlit/otlp-receiver/internal/tenant"
)

func New(svc *ingest.Service) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	mux.HandleFunc("/v1/traces", func(w http.ResponseWriter, r *http.Request) {
		handle(w, r, func(body []byte, contentType string) error {
			var req colltrace.ExportTraceServiceRequest
			if err := unmarshal(body, contentType, &req); err != nil {
				return err
			}
			return svc.Traces(r.Context(), tenant.ClientIP(r.RemoteAddr), credential(r), &req)
		})
	})
	mux.HandleFunc("/v1/logs", func(w http.ResponseWriter, r *http.Request) {
		handle(w, r, func(body []byte, contentType string) error {
			var req colllog.ExportLogsServiceRequest
			if err := unmarshal(body, contentType, &req); err != nil {
				return err
			}
			return svc.Logs(r.Context(), tenant.ClientIP(r.RemoteAddr), credential(r), &req)
		})
	})
	mux.HandleFunc("/v1/metrics", func(w http.ResponseWriter, r *http.Request) {
		handle(w, r, func(body []byte, contentType string) error {
			var req collmetric.ExportMetricsServiceRequest
			if err := unmarshal(body, contentType, &req); err != nil {
				return err
			}
			return svc.Metrics(r.Context(), tenant.ClientIP(r.RemoteAddr), credential(r), &req)
		})
	})
	return headerGuard(mux)
}

// NewStats serves GET /stats with pipeline counters. It is mounted on its own
// listener (OTLP_STATS_ADDR, loopback by default), never the public OTLP port.
func NewStats(stats func() any) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/stats", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(stats())
	})
	return mux
}

func headerGuard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Header.Del("x-database-config-id")
		r.Header.Del("X-Database-Config-Id")
		r.Header.Del("x-openlit-database-config-id")
		next.ServeHTTP(w, r)
	})
}

type decodeError struct{ error }

var errTooLarge = errors.New("payload too large")

const maxOTLPBody = 32 << 20

func handle(w http.ResponseWriter, r *http.Request, fn func([]byte, string) error) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	body, err := readBody(r)
	if err != nil {
		if errors.Is(err, errTooLarge) {
			http.Error(w, "payload too large", http.StatusRequestEntityTooLarge)
			return
		}
		http.Error(w, "invalid body", http.StatusBadRequest)
		return
	}
	if err := fn(body, r.Header.Get("Content-Type")); err != nil {
		if _, ok := err.(*decodeError); ok {
			http.Error(w, "invalid otlp payload", http.StatusBadRequest)
			return
		}
		status := ingest.HTTPStatus(err)
		if status == http.StatusUnauthorized {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if status == http.StatusTooManyRequests {
			w.Header().Set("Retry-After", "60")
			http.Error(w, "too many failed authentication attempts", http.StatusTooManyRequests)
			return
		}
		// Server-side failures (database, ClickHouse) are invisible to the
		// client, so log them. Errors never include the API key.
		log.Printf("otlp/http: ingest failed (%d): %v", status, err)
		http.Error(w, "ingest failed", status)
		return
	}
	w.WriteHeader(http.StatusOK)
}

func readBody(r *http.Request) ([]byte, error) {
	reader := r.Body
	if strings.EqualFold(r.Header.Get("Content-Encoding"), "gzip") {
		gz, err := gzip.NewReader(r.Body)
		if err != nil {
			return nil, err
		}
		defer gz.Close()
		reader = gz
	}
	limited := io.LimitReader(reader, int64(maxOTLPBody)+1)
	body, err := io.ReadAll(limited)
	if err != nil {
		return nil, err
	}
	if len(body) > maxOTLPBody {
		return nil, errTooLarge
	}
	return body, nil
}

func unmarshal(body []byte, contentType string, msg proto.Message) error {
	ct := strings.ToLower(contentType)
	if strings.Contains(ct, "json") {
		if err := protojson.Unmarshal(body, msg); err != nil {
			return &decodeError{err}
		}
		decodeHexIDs(msg)
		return nil
	}
	if err := proto.Unmarshal(body, msg); err != nil {
		return &decodeError{err}
	}
	return nil
}

const (
	traceIDSize = 16
	spanIDSize  = 8
)

// decodeHexIDs restores the trace and span IDs of an OTLP/JSON request.
// OTLP/JSON writes these IDs as hex strings, while protojson reads every
// bytes field as base64. A 32-character hex trace ID is also valid base64, so
// protojson accepts it and stores 24 bytes, and a 16-character hex span ID
// becomes 12 bytes. Neither is a valid ID length, so such a value is turned
// back into its original string and decoded as hex. IDs sent as base64 already
// have the right length and are left as they are.
func decodeHexIDs(msg proto.Message) {
	switch req := msg.(type) {
	case *colltrace.ExportTraceServiceRequest:
		for _, rs := range req.GetResourceSpans() {
			for _, ss := range rs.GetScopeSpans() {
				for _, span := range ss.GetSpans() {
					if span == nil {
						continue
					}
					span.TraceId = hexID(span.TraceId, traceIDSize)
					span.SpanId = hexID(span.SpanId, spanIDSize)
					span.ParentSpanId = hexID(span.ParentSpanId, spanIDSize)
					for _, link := range span.GetLinks() {
						if link == nil {
							continue
						}
						link.TraceId = hexID(link.TraceId, traceIDSize)
						link.SpanId = hexID(link.SpanId, spanIDSize)
					}
				}
			}
		}
	case *colllog.ExportLogsServiceRequest:
		for _, rl := range req.GetResourceLogs() {
			for _, sl := range rl.GetScopeLogs() {
				for _, rec := range sl.GetLogRecords() {
					if rec == nil {
						continue
					}
					rec.TraceId = hexID(rec.TraceId, traceIDSize)
					rec.SpanId = hexID(rec.SpanId, spanIDSize)
				}
			}
		}
	}
}

// hexID returns the ID of the given size that a hex string decoded as base64
// into b, or b unchanged when b is not such a value.
func hexID(b []byte, size int) []byte {
	// 2*size hex characters decode as base64 into 2*size*3/4 bytes.
	if len(b) != size*3/2 {
		return b
	}
	id, err := hex.DecodeString(base64.StdEncoding.EncodeToString(b))
	if err != nil || len(id) != size {
		return b
	}
	return id
}

func credential(r *http.Request) string {
	return tenant.Credential(r.Header.Get("Authorization"), r.Header.Get("x-openlit-api-key"))
}

func UnauthorizedFrom(err error) bool {
	return err == tenant.ErrUnauthorized
}
