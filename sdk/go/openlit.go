// Package openlit records LLM apps, agents and vector databases with OpenTelemetry.
//
// Start it once, and give your clients its HTTP client:
//
//	if err := openlit.Init(openlit.Config{}); err != nil {
//		log.Print(err)
//	}
//	defer openlit.Shutdown(context.Background())
//
//	client := openai.NewClient(option.WithHTTPClient(openlit.HTTPClient()))
//
// Any client that takes an *http.Client works this way, for every provider this package
// knows. What is recorded follows the OpenTelemetry GenAI conventions.
package openlit

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"sync"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"
	semconv "go.opentelemetry.io/otel/semconv/v1.41.0"
	"go.opentelemetry.io/otel/trace"

	"github.com/openlit/openlit/sdk/go/internal/genai"
	"github.com/openlit/openlit/sdk/go/internal/system"
	"github.com/openlit/openlit/sdk/go/internal/wire"
)

var state struct {
	sync.Mutex
	started bool
	owned   []owned
	// detach takes OpenLIT's processor off the app's own provider.
	detach func()
	// original is what http.DefaultTransport was.
	original http.RoundTripper
}

// stopped are the last providers Shutdown stopped. OpenTelemetry keeps them, but they are
// not the app's own.
var stopped []any

// Init starts recording. Call it once, as the app starts.
//
// OpenTelemetry providers the app has already set up are used, and left running by
// Shutdown. An error means that something could not be recorded. The app can go on.
func Init(config Config) error {
	state.Lock()
	defer state.Unlock()
	if state.started {
		slog.Warn("openlit: already started; ignoring this Init")
		return nil
	}
	if disabled, _ := environment("OTEL_SDK_DISABLED"); strings.EqualFold(disabled, "true") {
		return nil
	}
	ctx := context.Background()
	config = config.fromEnvironment()
	described, err := config.describe(ctx)

	processor := &genai.Processor{Attributes: config.CustomAttributes}
	if config.RedactContent || len(config.RedactPatterns) > 0 {
		processor.Redactor = genai.NewRedactor(config.RedactPatterns)
		processor.Attributes = processor.Redactor.Attributes(processor.Attributes)
	}
	tracers, ownTracers := config.tracerProvider(ctx, described, processor)
	meters, ownMeters := config.meterProvider(ctx, described)
	for _, provider := range []owned{ownTracers, ownMeters} {
		if provider != nil {
			state.owned = append(state.owned, provider)
		}
	}
	skipped := config.skipped()
	if skipped["anthropic"] {
		// Its client records on its own as well.
		_ = os.Setenv("ANTHROPIC_OPEN_TELEMETRY", "false")
	}

	pricing := &genai.Pricing{}
	pricing.Load(config.PricingJSON, !config.DisablePricingFetch)
	err = errors.Join(err, genai.Configure(&genai.Settings{
		Tracer:                tracers.Tracer(genai.ScopeName, trace.WithInstrumentationVersion(Version), trace.WithSchemaURL(genai.SchemaURL)),
		Meter:                 meters.Meter(genai.ScopeName, metric.WithInstrumentationVersion(Version), metric.WithSchemaURL(genai.SchemaURL)),
		Pricing:               pricing,
		Redactor:              processor.Redactor,
		CaptureContent:        !config.DisableMessageContent,
		MaxContentLength:      config.MaxContentLength,
		CaptureDBParameters:   config.CaptureDBParameters,
		DisableTokenEstimates: config.DisableTokenEstimates,
		MetricAttributes:      config.CustomMetricAttributes,
		Skip:                  skipped,
	}))
	if !config.DisableMetrics && config.CollectSystemMetrics {
		err = errors.Join(err, system.Collect(meters))
	}
	if !config.DisableMetrics && (config.CollectSystemMetrics || config.CollectGPUStats) {
		system.CollectGPU(meters)
	}
	if config.InstrumentDefaultTransport {
		state.original = http.DefaultTransport
		http.DefaultTransport = Transport(state.original)
	}
	state.started = true
	return err
}

// IsInitialized tells whether Init has run.
func IsInitialized() bool {
	state.Lock()
	defer state.Unlock()
	return state.started
}

// Flush sends everything recorded so far.
func Flush(ctx context.Context) error {
	state.Lock()
	defer state.Unlock()
	var failures []error
	for _, provider := range state.owned {
		failures = append(failures, provider.ForceFlush(ctx))
	}
	return errors.Join(failures...)
}

// Shutdown sends everything and stops recording. Defer it in main, or what is still
// waiting to be sent is lost.
func Shutdown(ctx context.Context) error {
	state.Lock()
	defer state.Unlock()
	_ = genai.Configure(nil)
	var failures []error
	stopped = nil
	for _, provider := range state.owned {
		failures = append(failures, provider.Shutdown(ctx))
		stopped = append(stopped, provider)
	}
	if state.detach != nil {
		state.detach()
	}
	if _, ours := http.DefaultTransport.(*wire.Transport); ours && state.original != nil {
		http.DefaultTransport = state.original
	}
	state.owned, state.detach, state.original, state.started = nil, nil, nil, false
	return errors.Join(failures...)
}

// HTTPClient gives a client that records requests to model providers and databases. Pass
// it to theirs. Requests to anything else are recorded as plain HTTP requests.
func HTTPClient() *http.Client { return &http.Client{Transport: Transport(nil)} }

// Transport is HTTPClient for apps that have a transport of their own. With nil it uses
// http.DefaultTransport.
func Transport(base http.RoundTripper) http.RoundTripper {
	if known, ok := base.(*wire.Transport); ok {
		return known
	}
	return &wire.Transport{Base: base}
}

// WithAttributes adds attributes to every span that is started with the context it
// gives, whichever instrumentation starts it.
func WithAttributes(ctx context.Context, attributes ...attribute.KeyValue) context.Context {
	return genai.WithAttributes(ctx, attributes...)
}

// WithSession records an id as gen_ai.conversation.id on what happens with the context.
//
// OpenLIT never makes one up: the GenAI conventions rule that out.
func WithSession(ctx context.Context, id string) context.Context {
	return WithAttributes(ctx, semconv.GenAIConversationID(id))
}

// WithAgentVersion records your own label as gen_ai.agent.version. The automatic
// openlit.agent.version_hash is recorded either way.
func WithAgentVersion(ctx context.Context, version string) context.Context {
	return WithAttributes(ctx, semconv.GenAIAgentVersion(version))
}
