package genai

import (
	"context"
	"slices"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	semconv "go.opentelemetry.io/otel/semconv/v1.41.0"
)

// WithAttributes adds attributes to every span started with the context it gives.
func WithAttributes(ctx context.Context, attributes ...attribute.KeyValue) context.Context {
	outer, _ := ctx.Value(attributesKey).([]attribute.KeyValue)
	return context.WithValue(ctx, attributesKey, slices.Concat(outer, attributes))
}

// Processor adds the app's attributes to spans, whichever instrumentation starts them.
type Processor struct {
	Attributes []attribute.KeyValue
	// Redactor may be nil.
	Redactor *Redactor
}

// OnStart implements sdktrace.SpanProcessor.
func (p *Processor) OnStart(ctx context.Context, span sdktrace.ReadWriteSpan) {
	span.SetAttributes(p.Attributes...)
	scoped, _ := ctx.Value(attributesKey).([]attribute.KeyValue)
	if p.Redactor != nil {
		scoped = p.Redactor.Attributes(scoped)
	}
	span.SetAttributes(scoped...)
}

// OnEnd implements sdktrace.SpanProcessor.
func (*Processor) OnEnd(sdktrace.ReadOnlySpan) {}

// Shutdown implements sdktrace.SpanProcessor.
func (*Processor) Shutdown(context.Context) error { return nil }

// ForceFlush implements sdktrace.SpanProcessor.
func (*Processor) ForceFlush(context.Context) error { return nil }

// Exporter corrects the spans of other instrumentations on their way out. It redacts them,
// and leaves the status of a success alone, as only an app may say that its work went well.
type Exporter struct {
	sdktrace.SpanExporter
	// Redactor may be nil.
	Redactor *Redactor
}

// ExportSpans implements sdktrace.SpanExporter.
func (e Exporter) ExportSpans(ctx context.Context, spans []sdktrace.ReadOnlySpan) error {
	corrected := make([]sdktrace.ReadOnlySpan, len(spans))
	for index, span := range spans {
		if span.InstrumentationScope().Name != ScopeName {
			if span.Status().Code == codes.Ok && isGenAI(span) {
				span = withoutStatus{span}
			}
			if e.Redactor != nil {
				span = e.Redactor.Span(span)
			}
		}
		corrected[index] = span
	}
	return e.SpanExporter.ExportSpans(ctx, corrected)
}

type withoutStatus struct{ sdktrace.ReadOnlySpan }

func (withoutStatus) Status() sdktrace.Status { return sdktrace.Status{} }

func isGenAI(span sdktrace.ReadOnlySpan) bool {
	return slices.ContainsFunc(span.Attributes(), func(item attribute.KeyValue) bool {
		return item.Key == semconv.GenAIOperationNameKey
	})
}
