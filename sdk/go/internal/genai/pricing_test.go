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
		output, read, write, hour := int64(100), int64(1000), int64(500), int64(250)
		usage := Usage{
			Input: &input, Output: &output, CacheRead: &read,
			CacheWrite: &write, CacheWriteHour: &hour,
		}
		got := prices.Chat(usage, "model")
		if got == nil {
			t.Fatal("missing price")
		}
		if math.IsNaN(*got) || math.Abs(*got-want) > 1e-9 {
			t.Errorf("%d input tokens: got %v, want %v", input, *got, want)
		}
	}

	check(2000, 1.6)
	check(2001, 3.603)
	check(2000, 1.6)
}
