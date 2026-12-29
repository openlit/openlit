package genai

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestRemotePricing(t *testing.T) {
	for _, test := range []struct {
		body string
		want float64
	}{
		{`{"embeddings":{"custom-embedding":0.25}}`, 0.5},
		{`{"chat":{},"embeddings":{"custom-embedding":0.25}}`, 0.5},
		{`{"embeddings":{}}`, 2},
		{`{"unrelated":{"custom-embedding":0.25}}`, 2},
		{`{"embeddings":"invalid"}`, 2},
		{`{}`, 2},
	} {
		t.Run(test.body, func(t *testing.T) {
			prices := new(Pricing)
			prices.Set(PriceTable{Embeddings: map[string]float64{"custom-embedding": 1}})
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				_, _ = fmt.Fprint(w, test.body)
			}))
			defer server.Close()
			// Run the refresh directly instead of racing the background loader.
			prices.refresh(server.URL)
			if got := prices.Embedding(2000, "custom-embedding"); got == nil || *got != test.want {
				t.Errorf("cost = %v, want %v", got, test.want)
			}
		})
	}
}
