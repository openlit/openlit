package genai

import (
	"math"
	"testing"
)

func TestLongContextKeepsUsualCachePrices(t *testing.T) {
	var prices Pricing
	if err := prices.set([]byte(`{"chat":{"model":{
		"promptPrice":1, "completionPrice":2,
		"cacheReadPrice":0.1, "cacheCreationPrice":1.2, "cacheCreation1hPrice":2,
		"longContext":{"threshold":2000, "promptPrice":3,
			"cacheReadPrice":0.3, "cacheCreationPrice":2.4, "cacheCreation1hPrice":4}
	}}}`)); err != nil {
		t.Fatal(err)
	}

	check := func(input int64, want float64) {
		t.Helper()
		usage := Usage{
			Input: &input, Output: new(int64(100)), CacheRead: new(int64(1000)),
			CacheWrite: new(int64(500)), CacheWriteHour: new(int64(250)),
		}
		got := prices.Chat(usage, "model")
		if got == nil {
			t.Fatal("missing price")
		}
		if math.Abs(*got-want) > 1e-9 {
			t.Errorf("%d input tokens: got %v, want %v", input, *got, want)
		}
	}

	check(2000, 1.6)
	check(2001, 3.603)
	check(2000, 1.6)
}
