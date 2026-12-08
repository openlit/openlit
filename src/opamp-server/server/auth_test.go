package server

import (
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"testing"

	"opamp-server/config"
)

func testServer(apiKey, env string) *Server {
	return &Server{
		config: &config.ServerConfig{
			APIKey: apiKey,
			TLS:    config.TLSConfig{Environment: env},
		},
		logger: NewOpAMPLogger(log.New(io.Discard, "", 0)),
	}
}

func doRequest(srv *Server, authHeader string) *httptest.ResponseRecorder {
	ok := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	req := httptest.NewRequest(http.MethodGet, "/api/agents", nil)
	if authHeader != "" {
		req.Header.Set("Authorization", authHeader)
	}
	rr := httptest.NewRecorder()
	srv.withAPIAuth(ok).ServeHTTP(rr, req)
	return rr
}

func TestWithAPIAuth_KeySet(t *testing.T) {
	srv := testServer("s3cret-key", "production")

	if rr := doRequest(srv, "Bearer s3cret-key"); rr.Code != http.StatusOK {
		t.Fatalf("valid key: got %d, want 200", rr.Code)
	}
	if rr := doRequest(srv, "Bearer wrong"); rr.Code != http.StatusUnauthorized {
		t.Fatalf("wrong key: got %d, want 401", rr.Code)
	}
	if rr := doRequest(srv, ""); rr.Code != http.StatusUnauthorized {
		t.Fatalf("no header: got %d, want 401", rr.Code)
	}
	if rr := doRequest(srv, "Bearer "); rr.Code != http.StatusUnauthorized {
		t.Fatalf("empty bearer: got %d, want 401", rr.Code)
	}
	// Case-insensitive scheme, exact token.
	if rr := doRequest(srv, "bearer s3cret-key"); rr.Code != http.StatusOK {
		t.Fatalf("lowercase scheme: got %d, want 200", rr.Code)
	}
}

func TestWithAPIAuth_NoKeyProductionFailsClosed(t *testing.T) {
	srv := testServer("", "production")
	if rr := doRequest(srv, "Bearer anything"); rr.Code != http.StatusServiceUnavailable {
		t.Fatalf("no key in production: got %d, want 503", rr.Code)
	}
	if rr := doRequest(srv, ""); rr.Code != http.StatusServiceUnavailable {
		t.Fatalf("no key in production, no header: got %d, want 503", rr.Code)
	}
}

func TestWithAPIAuth_NoKeyDevelopmentAllows(t *testing.T) {
	srv := testServer("", "development")
	if rr := doRequest(srv, ""); rr.Code != http.StatusOK {
		t.Fatalf("no key in development: got %d, want 200", rr.Code)
	}
}

func TestConstantTimeEqual(t *testing.T) {
	if !constantTimeEqual("abc", "abc") {
		t.Fatal("equal strings should match")
	}
	if constantTimeEqual("abc", "abcd") {
		t.Fatal("different-length strings should not match")
	}
	if constantTimeEqual("abc", "abd") {
		t.Fatal("different strings should not match")
	}
}
