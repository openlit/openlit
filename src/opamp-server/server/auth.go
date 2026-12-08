package server

import (
	"crypto/subtle"
	"net/http"
	"strings"
	"sync"
)

var warnNoAPIKeyOnce sync.Once

// bearerToken extracts the token from an `Authorization: Bearer <token>` header.
func bearerToken(r *http.Request) string {
	h := r.Header.Get("Authorization")
	const prefix = "Bearer "
	if len(h) > len(prefix) && strings.EqualFold(h[:len(prefix)], prefix) {
		return strings.TrimSpace(h[len(prefix):])
	}
	return ""
}

// constantTimeEqual compares two secrets in constant time with respect to their
// content. A length mismatch returns early (revealing only the length, not the
// bytes), matching the project's other secret checks.
func constantTimeEqual(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

// withAPIAuth guards the management HTTP API. These endpoints enumerate agents
// and push remote configuration / certificates to the fleet, so they must not
// be reachable without the shared secret.
//
//   - OPAMP_API_KEY set: every request must present it as `Authorization:
//     Bearer <key>` (constant-time check).
//   - OPAMP_API_KEY unset, production: the API is closed (503) — it fails
//     closed rather than serving a control plane unauthenticated.
//   - OPAMP_API_KEY unset, development: allowed, with a one-time warning, so
//     local development keeps working without setup.
func (srv *Server) withAPIAuth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := srv.config.APIKey
		if key == "" {
			if srv.config.IsProduction() {
				http.Error(w, "OpAMP management API is disabled: set OPAMP_API_KEY", http.StatusServiceUnavailable)
				return
			}
			warnNoAPIKeyOnce.Do(func() {
				srv.logger.Printf("WARNING: OPAMP_API_KEY is not set; the management API is unauthenticated in development. Set OPAMP_API_KEY before exposing it.")
			})
			next.ServeHTTP(w, r)
			return
		}

		provided := bearerToken(r)
		if provided == "" || !constantTimeEqual(provided, key) {
			w.Header().Set("WWW-Authenticate", "Bearer")
			http.Error(w, "Unauthorized", http.StatusUnauthorized)
			return
		}
		next.ServeHTTP(w, r)
	})
}
