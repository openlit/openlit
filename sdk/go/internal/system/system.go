// Package system records the machine an app runs on.
package system

import (
	"errors"

	"go.opentelemetry.io/contrib/instrumentation/host"
	"go.opentelemetry.io/contrib/instrumentation/runtime"
	"go.opentelemetry.io/otel/metric"
)

// Collect starts reporting CPU, memory and network, and Go's own runtime.
func Collect(meters metric.MeterProvider) error {
	return errors.Join(host.Start(host.WithMeterProvider(meters)), runtime.Start(runtime.WithMeterProvider(meters)))
}
