package openlit

import (
	"context"
	"log/slog"
	"net/url"
	"os"
	"reflect"
	"slices"
	"strings"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetricgrpc"
	"go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetrichttp"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracegrpc"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	"go.opentelemetry.io/otel/exporters/stdout/stdoutmetric"
	"go.opentelemetry.io/otel/exporters/stdout/stdouttrace"
	"go.opentelemetry.io/otel/metric"
	"go.opentelemetry.io/otel/metric/noop"
	"go.opentelemetry.io/otel/propagation"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	semconv "go.opentelemetry.io/otel/semconv/v1.45.0"
	"go.opentelemetry.io/otel/trace"

	"github.com/openlit/openlit/sdk/go/internal/genai"
)

// owned is a provider made here, to flush and stop with the SDK.
type owned interface {
	ForceFlush(context.Context) error
	Shutdown(context.Context) error
}

// describe gives the resource. What the app set wins over OTEL_RESOURCE_ATTRIBUTES.
func (c Config) describe(ctx context.Context) (*resource.Resource, error) {
	found := map[attribute.Key]string{}
	detected, err := resource.New(ctx, resource.WithFromEnv())
	for _, item := range detected.Attributes() {
		found[item.Key] = item.Value.String()
	}
	attributes := []attribute.KeyValue{
		semconv.ServiceName(firstText(c.ServiceName, found[semconv.ServiceNameKey], "default")),
		semconv.DeploymentEnvironmentNameKey.String(firstText(
			c.Environment, found[semconv.DeploymentEnvironmentNameKey], "default",
		)),
		semconv.TelemetryDistroName("openlit"), semconv.TelemetryDistroVersion(Version),
	}
	described, more := resource.New(ctx, resource.WithTelemetrySDK(), resource.WithFromEnv(),
		resource.WithAttributes(append(attributes, c.ResourceAttributes...)...))
	if err == nil {
		err = more
	}
	return described, err
}

func firstText(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

// isSet tells whether the app put a provider of its own in place of OpenTelemetry's
// placeholder, which has no name that can be used here.
func isSet(provider any) bool {
	if slices.Contains(stopped, provider) {
		return false
	}
	kind := reflect.TypeOf(provider)
	if kind.Kind() == reflect.Pointer {
		kind = kind.Elem()
	}
	return kind.PkgPath() != "go.opentelemetry.io/otel/internal/global"
}

func (c Config) tracerProvider(
	ctx context.Context, described *resource.Resource, processor *genai.Processor,
) (trace.TracerProvider, owned) {
	if current := otel.GetTracerProvider(); isSet(current) {
		if extensible, ok := current.(*sdktrace.TracerProvider); ok {
			extensible.RegisterSpanProcessor(processor)
			state.detach = func() { extensible.UnregisterSpanProcessor(processor) }
		}
		return current, nil
	}
	options := []sdktrace.TracerProviderOption{sdktrace.WithResource(described), sdktrace.WithSpanProcessor(processor)}
	if c.Sampler != nil {
		options = append(options, sdktrace.WithSampler(c.Sampler))
	}
	if c.IDGenerator != nil {
		options = append(options, sdktrace.WithIDGenerator(c.IDGenerator))
	}
	for _, name := range c.exporters("TRACES") {
		exporter, err := c.spanExporter(ctx, name)
		if err != nil {
			failed("traces", err)
			continue
		}
		if processor.Redactor != nil {
			exporter = genai.Exporter{SpanExporter: exporter, Redactor: processor.Redactor}
		}
		if c.DisableBatch || name == console {
			options = append(options, sdktrace.WithSyncer(exporter))
		} else {
			options = append(options, sdktrace.WithBatcher(exporter))
		}
	}
	provider := sdktrace.NewTracerProvider(options...)
	otel.SetTracerProvider(provider)
	otel.SetTextMapPropagator(propagation.NewCompositeTextMapPropagator(
		propagation.TraceContext{}, propagation.Baggage{}))
	return provider, provider
}

func (c Config) meterProvider(ctx context.Context, described *resource.Resource) (metric.MeterProvider, owned) {
	if c.DisableMetrics {
		return noop.NewMeterProvider(), nil
	}
	if current := otel.GetMeterProvider(); isSet(current) {
		return current, nil
	}
	options := []sdkmetric.Option{sdkmetric.WithResource(described)}
	for _, name := range c.exporters("METRICS") {
		exporter, err := c.metricExporter(ctx, name)
		if err != nil {
			failed("metrics", err)
			continue
		}
		options = append(options, sdkmetric.WithReader(sdkmetric.NewPeriodicReader(exporter)))
	}
	provider := sdkmetric.NewMeterProvider(options...)
	otel.SetMeterProvider(provider)
	return provider, provider
}

func failed(signal string, err error) {
	slog.Error("openlit: could not set up the exporter for "+signal, "error", err)
}

const (
	console = "console"
	otlp    = "otlp"
)

// exporters gives where to send a signal, by the names OTEL_<SIGNAL>_EXPORTER has.
func (c Config) exporters(signal string) []string {
	value, variable := environment("OTEL_" + signal + "_EXPORTER")
	if value == "" {
		endpoint, _ := environment("OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_"+signal+"_ENDPOINT")
		if c.OTLPEndpoint == "" && endpoint == "" {
			return []string{console}
		}
		return []string{otlp}
	}
	var known []string
	for name := range strings.SplitSeq(strings.ToLower(value), ",") {
		switch name = strings.TrimSpace(name); name {
		case console, otlp:
			known = append(known, name)
		case "none", "":
		default:
			slog.Warn("openlit: ignoring an unknown exporter", "name", name, "variable", variable)
		}
	}
	return known
}

// usesGRPC tells which protocol to send a signal with. HTTP is the default.
func usesGRPC(signal string) bool {
	protocol, _ := environment("OTEL_EXPORTER_OTLP_"+signal+"_PROTOCOL", "OTEL_EXPORTER_OTLP_PROTOCOL")
	return protocol == "grpc"
}

// address gives where to send a signal, or nothing to leave it to the environment.
func (c Config) address(signal, path string, grpc bool) string {
	if c.OTLPEndpoint == "" || os.Getenv("OTEL_EXPORTER_OTLP_"+signal+"_ENDPOINT") != "" {
		return ""
	}
	base := strings.TrimSuffix(c.OTLPEndpoint, "/")
	if !strings.Contains(base, "://") {
		base = "http://" + base
	}
	if parsed, err := url.Parse(base); grpc || err != nil || parsed.Host == "" {
		return base
	}
	return strings.TrimSuffix(base, "/") + path
}

func (c Config) spanExporter(ctx context.Context, name string) (sdktrace.SpanExporter, error) {
	if name == console {
		return stdouttrace.New(stdouttrace.WithPrettyPrint())
	}
	if usesGRPC("TRACES") {
		var options []otlptracegrpc.Option
		if address := c.address("TRACES", "", true); address != "" {
			options = append(options, otlptracegrpc.WithEndpointURL(address))
		}
		if c.OTLPHeaders != nil {
			options = append(options, otlptracegrpc.WithHeaders(c.OTLPHeaders))
		}
		return otlptracegrpc.New(ctx, options...)
	}
	var options []otlptracehttp.Option
	if address := c.address("TRACES", "/v1/traces", false); address != "" {
		options = append(options, otlptracehttp.WithEndpointURL(address))
	}
	if c.OTLPHeaders != nil {
		options = append(options, otlptracehttp.WithHeaders(c.OTLPHeaders))
	}
	return otlptracehttp.New(ctx, options...)
}

func (c Config) metricExporter(ctx context.Context, name string) (sdkmetric.Exporter, error) {
	if name == console {
		return stdoutmetric.New(stdoutmetric.WithPrettyPrint())
	}
	if usesGRPC("METRICS") {
		var options []otlpmetricgrpc.Option
		if address := c.address("METRICS", "", true); address != "" {
			options = append(options, otlpmetricgrpc.WithEndpointURL(address))
		}
		if c.OTLPHeaders != nil {
			options = append(options, otlpmetricgrpc.WithHeaders(c.OTLPHeaders))
		}
		return otlpmetricgrpc.New(ctx, options...)
	}
	var options []otlpmetrichttp.Option
	if address := c.address("METRICS", "/v1/metrics", false); address != "" {
		options = append(options, otlpmetrichttp.WithEndpointURL(address))
	}
	if c.OTLPHeaders != nil {
		options = append(options, otlpmetrichttp.WithHeaders(c.OTLPHeaders))
	}
	return otlpmetrichttp.New(ctx, options...)
}
