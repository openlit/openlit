package genai

import (
	_ "embed"
	"encoding/json"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"sync/atomic"
	"time"
)

// PricingURL is where the current price list is.
const PricingURL = "https://raw.githubusercontent.com/openlit/openlit/main/assets/pricing.json"

//go:embed pricing.json
var bundledPrices []byte

// ChatPrice is in USD for 1000 tokens.
type ChatPrice struct {
	Prompt     float64  `json:"promptPrice"`
	Completion float64  `json:"completionPrice"`
	CacheRead  *float64 `json:"cacheReadPrice"`
	CacheWrite *float64 `json:"cacheCreationPrice"`
	// CacheWriteHour is for what stays in the cache for an hour, not a few minutes.
	CacheWriteHour *float64 `json:"cacheCreation1hPrice"`
	// LongContext has the prices of a call with more input tokens than its threshold.
	LongContext json.RawMessage `json:"longContext"`
}

func (p ChatPrice) forInput(tokens int64) ChatPrice {
	var long struct{ Threshold float64 }
	if json.Unmarshal(p.LongContext, &long) != nil || long.Threshold <= 0 || float64(tokens) <= long.Threshold {
		return p
	}
	// Unmarshal writes through non-nil pointers. Keep the usual cache prices
	// in the shared table unchanged when applying this call's overrides.
	longer := p
	longer.CacheRead = copyRate(p.CacheRead)
	longer.CacheWrite = copyRate(p.CacheWrite)
	longer.CacheWriteHour = copyRate(p.CacheWriteHour)
	longer.LongContext = nil
	if json.Unmarshal(p.LongContext, &longer) != nil {
		return p
	}
	return longer
}

func copyRate(rate *float64) *float64 {
	if rate == nil {
		return nil
	}
	value := *rate
	return &value
}

// PriceTable has the price of each model, by what it makes.
type PriceTable struct {
	Chat       map[string]ChatPrice                     `json:"chat"`
	Embeddings map[string]float64                       `json:"embeddings"`
	Images     map[string]map[string]map[string]float64 `json:"images"`
	Audio      map[string]float64                       `json:"audio"`
	Videos     map[string]float64                       `json:"videos"`
}

// Pricing looks up what a call cost, in USD. A price list ships with the module, so
// prices are there at once. The current one is fetched in the background and never
// delays a call.
type Pricing struct{ table atomic.Pointer[PriceTable] }

// Load reads prices from a file or URL, or takes the default list if source is empty.
// The default list is only brought up to date if refresh says so.
func (p *Pricing) Load(source string, refresh bool) {
	if source != "" && !strings.HasPrefix(source, "http://") && !strings.HasPrefix(source, "https://") {
		data, err := os.ReadFile(source)
		if err == nil {
			err = p.set(data)
		}
		if err != nil {
			slog.Error("openlit: could not read the price list", "file", source, "error", err)
		}
		return
	}
	if source == "" {
		source = PricingURL
		if err := p.set(bundledPrices); err != nil {
			slog.Error("openlit: could not read the bundled price list", "error", err)
		}
		if !refresh {
			return
		}
	}
	go p.refresh(source)
}

// Set replaces the whole price list.
func (p *Pricing) Set(table PriceTable) { p.table.Store(&table) }

func (p *Pricing) set(data []byte) error {
	var table PriceTable
	if err := json.Unmarshal(data, &table); err != nil {
		return err
	}
	p.Set(table)
	return nil
}

func (p *Pricing) refresh(url string) {
	// Not the app's client, so nothing records it.
	client := &http.Client{
		Timeout:   10 * time.Second,
		Transport: &http.Transport{Proxy: http.ProxyFromEnvironment},
	}
	defer client.CloseIdleConnections()
	response, err := client.Get(url)
	if err != nil {
		slog.Debug("openlit: could not refresh prices", "error", err)
		return
	}
	defer response.Body.Close()
	var table PriceTable
	if response.StatusCode == http.StatusOK && json.NewDecoder(response.Body).Decode(&table) == nil &&
		len(table.Chat) > 0 {
		p.Set(table)
	}
}

func find[T any](prices map[string]T, models ...string) (price T, found bool) {
	for _, model := range models {
		if price, found = prices[model]; found {
			return price, true
		}
		// Gateways put the maker in front: "openai/gpt-4o".
		if _, short, ok := strings.Cut(model, "/"); ok {
			if price, found = prices[short]; found {
				return price, true
			}
		}
	}
	return price, false
}

func (p *Pricing) prices() *PriceTable {
	if table := p.table.Load(); table != nil {
		return table
	}
	return &PriceTable{}
}

// Chat prices a model call. Input tokens include the cached ones, which cost less only
// when the model has a price for them.
func (p *Pricing) Chat(usage Usage, models ...string) *float64 {
	price, ok := find(p.prices().Chat, models...)
	if !ok {
		return nil
	}
	price = price.forInput(count(usage.Input))
	written, hour := count(usage.CacheWrite), int64(0)
	if price.CacheWriteHour != nil {
		hour = min(count(usage.CacheWriteHour), written)
	}
	plain, cost := count(usage.Input), 0.0
	for _, cached := range []struct {
		tokens int64
		price  *float64
	}{{count(usage.CacheRead), price.CacheRead}, {written - hour, price.CacheWrite}, {hour, price.CacheWriteHour}} {
		if cached.price != nil {
			cost += float64(cached.tokens) * *cached.price
			plain -= cached.tokens
		}
	}
	cost += float64(max(plain, 0))*price.Prompt + float64(count(usage.Output))*price.Completion
	return &[]float64{cost / 1000}[0]
}

func count(tokens *int64) int64 {
	if tokens == nil {
		return 0
	}
	return *tokens
}

func scaled(prices map[string]float64, amount float64, models ...string) *float64 {
	price, ok := find(prices, models...)
	if !ok {
		return nil
	}
	price *= amount
	return &price
}

// Embedding prices an embeddings call.
func (p *Pricing) Embedding(tokens int64, models ...string) *float64 {
	return scaled(p.prices().Embeddings, float64(tokens)/1000, models...)
}

// Speech prices speech made from text.
func (p *Pricing) Speech(characters int, model string) *float64 {
	return scaled(p.prices().Audio, float64(characters)/1000, model)
}

// Transcript prices speech turned into text.
func (p *Pricing) Transcript(seconds float64, model string) *float64 {
	return scaled(p.prices().Audio, seconds, model)
}

// Video prices generated video.
func (p *Pricing) Video(seconds float64, model string) *float64 {
	return scaled(p.prices().Videos, seconds, model)
}

// Image prices generated images.
func (p *Pricing) Image(model, size, quality string, count float64) *float64 {
	prices, _ := find(p.prices().Images, model)
	price, ok := prices[quality][size]
	if !ok {
		return nil
	}
	price *= count
	return &price
}
