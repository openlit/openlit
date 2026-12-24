package openlit

import (
	"encoding/json"
	"log/slog"
	"os"
	"strconv"
	"strings"

	"go.opentelemetry.io/otel/attribute"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
)

// Config is what Init takes. All of it is optional. What is left out is read from the
// environment variable named beside it.
type Config struct {
	// ServiceName names this service (OTEL_SERVICE_NAME).
	ServiceName string
	// Environment is where it runs, such as "production" (deployment.environment.name in
	// OTEL_RESOURCE_ATTRIBUTES).
	Environment string
	// OTLPEndpoint is where to send telemetry (OTEL_EXPORTER_OTLP_ENDPOINT). It is
	// printed if there is none.
	OTLPEndpoint string
	// OTLPHeaders are for the endpoint, such as an API key (OTEL_EXPORTER_OTLP_HEADERS).
	OTLPHeaders map[string]string

	// DisableMessageContent leaves prompts and responses out of spans
	// (OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT=false).
	DisableMessageContent bool
	// MaxContentLength shortens each recorded text to this many characters
	// (OPENLIT_MAX_CONTENT_LENGTH).
	MaxContentLength int
	// RedactContent hides secrets and personal data, such as API keys, emails and card
	// numbers, in everything recorded (OPENLIT_REDACT_CONTENT). What is sent to models
	// does not change.
	RedactContent bool
	// RedactPatterns are regular expressions for more to hide, by a label for what they
	// find. They turn RedactContent on.
	RedactPatterns map[string]string

	// CustomAttributes are added to every span (OPENLIT_CUSTOM_ATTRIBUTES). For values
	// that change per request, use WithAttributes.
	CustomAttributes []attribute.KeyValue
	// CustomMetricAttributes are added to every GenAI metric
	// (OPENLIT_CUSTOM_METRICS_ATTRIBUTES). Keep the number of different values low.
	CustomMetricAttributes []attribute.KeyValue
	// ResourceAttributes describe this service further, and win over what OpenLIT and
	// OTEL_RESOURCE_ATTRIBUTES say.
	ResourceAttributes []attribute.KeyValue

	// DisabledInstrumentors are providers and databases to leave alone, such as "openai"
	// (OPENLIT_DISABLED_INSTRUMENTORS). "http" leaves out the span of each HTTP request.
	DisabledInstrumentors []string
	// InstrumentDefaultTransport records every client that uses http.DefaultTransport,
	// without passing it HTTPClient (OPENLIT_INSTRUMENT_DEFAULT_TRANSPORT). It is off by
	// default, as code that expects an *http.Transport there would no longer find one.
	InstrumentDefaultTransport bool

	// PricingJSON is a file or URL with your own model prices (OPENLIT_PRICING_JSON).
	PricingJSON string
	// DisablePricingFetch keeps to the prices that come with this package.
	DisablePricingFetch bool

	// DisableTokenEstimates records no token counts for calls whose provider gives none
	// (OPENLIT_DISABLE_TOKEN_ESTIMATES). By default they are estimated from the text.
	DisableTokenEstimates bool

	// DisableBatch exports each span as it ends. Slow; for debugging
	// (OPENLIT_DISABLE_BATCH).
	DisableBatch bool
	// DisableMetrics records spans only (OPENLIT_DISABLE_METRICS).
	DisableMetrics bool
	// CollectGPUStats records GPU metrics (OPENLIT_COLLECT_GPU_STATS).
	CollectGPUStats bool
	// CollectSystemMetrics records CPU, memory, network, GPU and Go runtime metrics
	// (OPENLIT_COLLECT_SYSTEM_METRICS).
	CollectSystemMetrics bool
	// CaptureDBParameters records what database queries look for, which can be sensitive
	// (OPENLIT_CAPTURE_DB_PARAMETERS).
	CaptureDBParameters bool
	// Sampler and IDGenerator replace OpenTelemetry's own. They have no effect if the
	// app set up its own tracer provider.
	Sampler     sdktrace.Sampler
	IDGenerator sdktrace.IDGenerator
}

// environment reads settings, taking the first variable that is set.
func environment(names ...string) (value, name string) {
	for _, name := range names {
		if value := strings.TrimSpace(os.Getenv(name)); value != "" {
			return value, name
		}
	}
	return "", ""
}

func isTrue(value string) bool {
	switch strings.ToLower(value) {
	case "true", "1", "yes":
		return true
	}
	return false
}

// fromEnvironment fills in what the app did not set.
func (c Config) fromEnvironment() Config {
	texts := map[*string]string{
		&c.PricingJSON: "OPENLIT_PRICING_JSON", &c.ServiceName: "OTEL_SERVICE_NAME",
	}
	for field, name := range texts {
		if *field == "" {
			*field, _ = environment(name)
		}
	}
	flags := map[*bool]string{
		&c.DisableBatch:               "OPENLIT_DISABLE_BATCH",
		&c.DisableTokenEstimates:      "OPENLIT_DISABLE_TOKEN_ESTIMATES",
		&c.DisableMetrics:             "OPENLIT_DISABLE_METRICS",
		&c.CollectGPUStats:            "OPENLIT_COLLECT_GPU_STATS",
		&c.CollectSystemMetrics:       "OPENLIT_COLLECT_SYSTEM_METRICS",
		&c.CaptureDBParameters:        "OPENLIT_CAPTURE_DB_PARAMETERS",
		&c.InstrumentDefaultTransport: "OPENLIT_INSTRUMENT_DEFAULT_TRANSPORT",
	}
	for field, name := range flags {
		value, _ := environment(name)
		*field = *field || isTrue(value)
	}
	if value, _ := environment(
		"OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT", "OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT",
	); value != "" && !isTrue(value) && !strings.EqualFold(value, "span_only") {
		c.DisableMessageContent = true
	}
	if value, name := environment("OPENLIT_MAX_CONTENT_LENGTH"); c.MaxContentLength == 0 && value != "" {
		limit, err := strconv.Atoi(value)
		if err != nil || limit < 0 {
			slog.Warn("openlit: ignoring " + name + ": not a number")
		} else {
			c.MaxContentLength = limit
		}
	}
	if value, name := environment("OPENLIT_REDACT_CONTENT"); value != "" && !c.RedactContent && c.RedactPatterns == nil {
		if strings.HasPrefix(value, "{") {
			c.RedactPatterns = map[string]string{}
			for _, item := range object(name, value) {
				c.RedactPatterns[string(item.Key)] = item.Value.String()
			}
		} else {
			c.RedactContent = isTrue(value)
		}
	}
	if value, name := environment("OPENLIT_CUSTOM_ATTRIBUTES"); c.CustomAttributes == nil {
		c.CustomAttributes = object(name, value)
	}
	if value, name := environment("OPENLIT_CUSTOM_METRICS_ATTRIBUTES"); c.CustomMetricAttributes == nil {
		c.CustomMetricAttributes = object(name, value)
	}
	if value, _ := environment("OPENLIT_DISABLED_INSTRUMENTORS"); c.DisabledInstrumentors == nil && value != "" {
		for name := range strings.SplitSeq(value, ",") {
			c.DisabledInstrumentors = append(c.DisabledInstrumentors, strings.TrimSpace(name))
		}
	}
	return c
}

// object reads attributes from a variable that holds a JSON object.
func object(name, value string) []attribute.KeyValue {
	if value == "" {
		return nil
	}
	var fields map[string]any
	if err := json.Unmarshal([]byte(value), &fields); err != nil {
		slog.Warn("openlit: ignoring " + name + `: expected a JSON object such as {"key": "value"}`)
		return nil
	}
	attributes := make([]attribute.KeyValue, 0, len(fields))
	for key, field := range fields {
		attributes = append(attributes, toAttribute(key, field))
	}
	return attributes
}

func toAttribute(key string, value any) attribute.KeyValue {
	switch value := value.(type) {
	case string:
		return attribute.String(key, value)
	case bool:
		return attribute.Bool(key, value)
	case float64:
		if whole := int64(value); float64(whole) == value {
			return attribute.Int64(key, whole)
		}
		return attribute.Float64(key, value)
	}
	encoded, _ := json.Marshal(value)
	return attribute.String(key, string(encoded))
}

// names give what the other SDKs call an integration, where that is not what the
// conventions call its provider.
var names = map[string][]string{
	"bedrock":            {"aws.bedrock"},
	"google-genai":       {"gcp.gemini"},
	"google-ai-studio":   {"gcp.gemini"},
	"vertexai":           {"gcp.vertex_ai"},
	"azure-ai-inference": {"azure.ai.inference"},
	"openai":             {"openai", "azure.ai.openai"},
	"oci":                {"oracle_cloud.generative_ai"},
}

// skipped gives the providers and databases to leave alone, as the conventions name them.
func (c Config) skipped() map[string]bool {
	skipped := map[string]bool{}
	for _, name := range c.DisabledInstrumentors {
		name = strings.ReplaceAll(strings.ToLower(name), "_", "-")
		if known := names[name]; known != nil {
			for _, provider := range known {
				skipped[provider] = true
			}
		} else {
			skipped[strings.ReplaceAll(name, "x-ai", "x_ai")] = true
		}
	}
	return skipped
}
