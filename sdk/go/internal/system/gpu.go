package system

import (
	"context"
	"encoding/json"
	"log/slog"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"
	semconv "go.opentelemetry.io/otel/semconv/v1.41.0"
)

// The metrics have the names and units of the OpenTelemetry hardware conventions, as in
// the other SDKs and the OpenLIT GPU collector.
const (
	utilization = "hw.gpu.utilization"
	memoryLimit = "hw.gpu.memory.limit"
	memoryUsage = "hw.gpu.memory.usage"
	temperature = "hw.temperature"
	fanSpeed    = "hw.fan.speed_ratio"
	power       = "hw.power"

	mebibyte = 1024 * 1024
)

type reading struct {
	metric string
	text   string
	scale  float64
	task   string
}

type gpu struct {
	id, name string
	readings []reading
}

// vendor is a tool that comes with a driver.
type vendor struct {
	name    string
	command []string
	parse   func(output []byte) []gpu
}

var vendors = []vendor{
	{"NVIDIA", []string{
		"nvidia-smi", "--query-gpu=uuid,name,utilization.gpu,utilization.encoder,utilization.decoder," +
			"temperature.gpu,fan.speed,memory.total,memory.used,power.draw", "--format=csv,noheader,nounits",
	}, parseNvidia},
	{"AMD", []string{
		"rocm-smi", "--showuniqueid", "--showproductname", "--showuse", "--showmeminfo", "vram",
		"--showtemp", "--showfan", "--showpower", "--json",
	}, parseAMD},
}

func parseNvidia(output []byte) []gpu {
	var found []gpu
	for line := range strings.Lines(string(output)) {
		values := strings.Split(strings.TrimSpace(line), ",")
		if len(values) < 10 {
			continue
		}
		found = append(found, gpu{strings.TrimSpace(values[0]), strings.TrimSpace(values[1]), []reading{
			{utilization, values[2], 0.01, "general"},
			{utilization, values[3], 0.01, "encoder"},
			{utilization, values[4], 0.01, "decoder"},
			{temperature, values[5], 1, ""},
			{fanSpeed, values[6], 0.01, ""},
			{memoryLimit, values[7], mebibyte, ""},
			{memoryUsage, values[8], mebibyte, ""},
			{power, values[9], 1, ""},
		}})
	}
	return found
}

func parseAMD(output []byte) []gpu {
	var cards map[string]map[string]string
	if json.Unmarshal(output, &cards) != nil {
		return nil
	}
	var found []gpu
	for card, data := range cards {
		if !strings.HasPrefix(card, "card") {
			continue
		}
		first := func(keys ...string) string {
			for _, key := range keys {
				if value, ok := data[key]; ok {
					return value
				}
			}
			return card
		}
		found = append(found, gpu{first("Unique ID"), first("Card series", "Card Series", "Card SKU"), []reading{
			{utilization, data["GPU use (%)"], 0.01, "general"},
			{temperature, data["Temperature (Sensor edge) (C)"], 1, ""},
			{fanSpeed, data["Fan speed (%)"], 0.01, ""},
			{memoryLimit, data["VRAM Total Memory (B)"], 1, ""},
			{memoryUsage, data["VRAM Total Used Memory (B)"], 1, ""},
			{power, first("Average Graphics Package Power (W)", "Current Socket Graphics Package Power (W)"), 1, ""},
		}})
	}
	return found
}

func (v vendor) read(ctx context.Context) []gpu {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	output, err := exec.CommandContext(ctx, v.command[0], v.command[1:]...).Output() //nolint:gosec // Fixed commands.
	if err != nil {
		return nil
	}
	return v.parse(output)
}

// CollectGPU starts reporting GPUs, if there are any. It looks for them in the
// background, as a driver can take a while to answer.
func CollectGPU(meters metric.MeterProvider) {
	go func() {
		for _, vendor := range vendors {
			if len(vendor.read(context.Background())) > 0 {
				if err := vendor.report(meters); err != nil {
					slog.Warn("openlit: could not record GPUs", "error", err)
				}
				return
			}
		}
		slog.Info("openlit: no GPU found; not collecting GPU metrics")
	}()
}

func (v vendor) report(meters metric.MeterProvider) error {
	meter := meters.Meter("openlit.instrumentation.gpu")
	instruments := map[string]metric.Float64Observable{}
	var observables []metric.Observable
	for name, unit := range map[string]string{utilization: "1", temperature: "Cel", fanSpeed: "1", power: "W"} {
		gauge, err := meter.Float64ObservableGauge(name, metric.WithUnit(unit))
		if err != nil {
			return err
		}
		instruments[name], observables = gauge, append(observables, gauge)
	}
	for _, name := range []string{memoryLimit, memoryUsage} {
		counter, err := meter.Float64ObservableUpDownCounter(name, metric.WithUnit("By"))
		if err != nil {
			return err
		}
		instruments[name], observables = counter, append(observables, counter)
	}
	_, err := meter.RegisterCallback(func(ctx context.Context, observer metric.Observer) error {
		for _, card := range v.read(ctx) {
			attributes := []attribute.KeyValue{
				semconv.HwTypeGpu, semconv.HwID(card.id), semconv.HwName(card.name), semconv.HwVendor(v.name),
			}
			for _, item := range card.readings {
				// A driver says "[N/A]" for what it cannot tell.
				value, err := strconv.ParseFloat(strings.TrimSpace(item.text), 64)
				if err != nil {
					continue
				}
				with := attributes[:len(attributes):len(attributes)]
				if item.task != "" {
					with = append(with, semconv.HwGpuTaskKey.String(item.task))
				}
				observer.ObserveFloat64(instruments[item.metric], value*item.scale, metric.WithAttributes(with...))
			}
		}
		return nil
	}, observables...)
	return err
}
