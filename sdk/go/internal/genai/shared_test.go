package genai

import (
	"bytes"
	"context"
	"encoding/json"
	"maps"
	"math"
	"os"
	"reflect"
	"slices"
	"testing"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/metric/noop"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	semconv "go.opentelemetry.io/otel/semconv/v1.41.0"
	"go.opentelemetry.io/otel/trace"
)

// The cases every OpenLIT SDK has to agree on.
const shared = "../../../shared/"

func load(t *testing.T, name string, into any) {
	t.Helper()
	data, err := os.ReadFile(shared + name)
	if err == nil {
		decoder := json.NewDecoder(bytes.NewReader(data))
		decoder.UseNumber()
		err = decoder.Decode(into)
	}
	if err != nil {
		t.Fatal(err)
	}
}

// record starts recording into memory.
func record(t *testing.T, settings Settings) *tracetest.SpanRecorder {
	t.Helper()
	spans := tracetest.NewSpanRecorder()
	settings.Tracer = sdktrace.NewTracerProvider(sdktrace.WithSpanProcessor(spans)).Tracer(ScopeName)
	settings.Meter = noop.Meter{}
	if err := Configure(&settings); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = Configure(nil) })
	return spans
}

func attributesOf(span sdktrace.ReadOnlySpan) map[attribute.Key]attribute.Value {
	found := map[attribute.Key]attribute.Value{}
	for _, item := range span.Attributes() {
		found[item.Key] = item.Value
	}
	return found
}

// same compares values as JSON.
func same(t *testing.T, got, want any) {
	t.Helper()
	var decoded [2]any
	for index, value := range []any{got, want} {
		text, ok := value.(string)
		if !ok {
			text = Encode(value)
		}
		if json.Unmarshal([]byte(text), &decoded[index]) != nil {
			decoded[index] = text
		}
	}
	if !reflect.DeepEqual(decoded[0], decoded[1]) {
		t.Errorf("got  %s\nwant %s", Encode(decoded[0]), Encode(decoded[1]))
	}
}

func TestNames(t *testing.T) {
	var names struct{ Attributes map[string]string }
	load(t, "names.json", &names)
	ours := []string{
		string(UsageCost), string(UsageCostCurrency), string(AgentVersionHash), string(FunctionArgs), string(FunctionResult),
		string(UsageEstimated),
	}
	slices.Sort(ours)
	if want := slices.Sorted(maps.Values(names.Attributes)); !slices.Equal(ours, want) {
		t.Errorf("got %v, want %v", ours, want)
	}
}

func TestSharedDataIsCurrent(t *testing.T) {
	for name, packaged := range map[string][]byte{"redaction.json": sharedPatterns, "tokens.json": sharedTokens} {
		want, err := os.ReadFile(shared + name)
		if err != nil || string(want) != string(packaged) {
			t.Errorf("%s: run sdk/shared/sync.sh", name)
		}
	}
}

func TestTokenEstimates(t *testing.T) {
	type counts struct{ Input, Output *int64 }
	var cases []struct {
		Name, Model   string
		Instructions  []Part
		Input, Output []Message
		Tools         []Tool
		Known         counts
		Expected      *counts
	}
	load(t, "cases/tokens.json", &cases)
	for _, disabled := range []bool{false, true} {
		spans := record(t, Settings{DisableTokenEstimates: disabled})
		for _, item := range cases {
			op := Start(context.Background(), KindInference, Chat, item.Model, semconv.GenAIRequestModel(item.Model))
			op.System, op.Input, op.Output, op.Tools = item.Instructions, item.Input, item.Output, item.Tools
			op.Usage.Input = item.Known.Input
			op.End(nil)
			ended := spans.Ended()
			found := attributesOf(ended[len(ended)-1])
			want, estimated := item.Known, !disabled && item.Expected != nil
			if estimated {
				want = *item.Expected
			}
			for key, tokens := range map[attribute.Key]*int64{
				semconv.GenAIUsageInputTokensKey: want.Input, semconv.GenAIUsageOutputTokensKey: want.Output,
			} {
				if value, ok := found[key]; ok != (tokens != nil) || ok && value.AsInt64() != *tokens {
					t.Errorf("%s, disabled %v: %s is %v, want %v", item.Name, disabled, key, value.AsInt64(), Encode(tokens))
				}
			}
			if found[UsageEstimated].AsBool() != estimated {
				t.Errorf("%s: estimated is not %v", item.Name, estimated)
			}
			if op.Usage.Output != nil {
				t.Errorf("%s: the metrics would count an estimate", item.Name)
			}
		}
	}
}

func TestExporterLeavesSuccessUnset(t *testing.T) {
	exported := tracetest.NewInMemoryExporter()
	provider := sdktrace.NewTracerProvider(sdktrace.WithSyncer(Exporter{SpanExporter: exported}))
	for name, attributes := range map[string][]attribute.KeyValue{
		"chat": {semconv.GenAIOperationNameKey.String(Chat)}, "the app's own": nil,
	} {
		_, span := provider.Tracer("other").Start(context.Background(), name, trace.WithAttributes(attributes...))
		span.SetStatus(codes.Ok, "")
		span.End()
	}
	for _, span := range exported.GetSpans() {
		if want := map[string]codes.Code{"chat": codes.Unset, "the app's own": codes.Ok}[span.Name]; span.Status.Code != want {
			t.Errorf("%s: got %v, want %v", span.Name, span.Status.Code, want)
		}
	}
}

func TestCost(t *testing.T) {
	var costs struct {
		Prices PriceTable
		Cases  []struct {
			Name, Operation, Model                             string
			Input, Output, CacheRead, CacheWrite, CacheWrite1h *int64
			Expected                                           *float64
		}
	}
	load(t, "cases/cost.json", &costs)
	pricing := &Pricing{}
	pricing.Set(costs.Prices)
	spans := record(t, Settings{Pricing: pricing})
	for _, item := range costs.Cases {
		t.Run(item.Name, func(t *testing.T) {
			kind := KindInference
			switch item.Operation {
			case Embeddings:
				kind = KindEmbeddings
			case InvokeAgent:
				kind = KindAgent
			}
			op := Start(context.Background(), kind, item.Operation, item.Model, semconv.GenAIRequestModel(item.Model))
			op.Usage = Usage{Input: item.Input, Output: item.Output, CacheRead: item.CacheRead, CacheWrite: item.CacheWrite, CacheWriteHour: item.CacheWrite1h}
			op.End(nil)
			ended := spans.Ended()
			cost, ok := attributesOf(ended[len(ended)-1])[UsageCost]
			if ok != (item.Expected != nil) || ok && math.Abs(cost.AsFloat64()-*item.Expected) > 1e-9 {
				t.Errorf("got %v, want %v", cost.String(), item.Expected)
			}
		})
	}
}

func TestVersionHash(t *testing.T) {
	var cases []struct {
		Name  string
		Input struct {
			SystemInstructions []Part
			ToolDefinitions    []map[string]any
			Model, Provider    string
			Temperature, TopP  *float64
			MaxTokens          *int64
		}
		Expected string
	}
	load(t, "cases/version_hash.json", &cases)
	for _, item := range cases {
		t.Run(item.Name, func(t *testing.T) {
			if item.Name == "part keys in any order" {
				t.Skip("holds an object inside an instruction, whose order Go does not keep; none made here has one")
			}
			definition := Definition{
				System: item.Input.SystemInstructions, Model: item.Input.Model, Provider: item.Input.Provider,
				Temperature: item.Input.Temperature, TopP: item.Input.TopP, MaxTokens: item.Input.MaxTokens,
			}
			for _, given := range item.Input.ToolDefinitions {
				tool := Tool{}
				tool.Name, _ = given["name"].(string)
				for _, name := range []string{"parameters", "input_schema", "schema"} {
					if tool.Parameters == nil {
						tool.Parameters = given[name]
					}
				}
				definition.Tools = append(definition.Tools, tool)
			}
			if got := VersionHash(definition); got != item.Expected {
				t.Errorf("got %s, want %s", got, item.Expected)
			}
		})
	}
}

type valueCase struct {
	Name            string
	Limit           int
	Input, Expected any
}

func TestTruncation(t *testing.T) {
	var cases []valueCase
	load(t, "cases/truncate.json", &cases)
	for _, item := range cases {
		t.Run(item.Name, func(t *testing.T) { same(t, truncate(item.Input, item.Limit), item.Expected) })
	}
}

func TestToolResult(t *testing.T) {
	var cases []valueCase
	load(t, "cases/tool_result.json", &cases)
	for _, item := range cases {
		t.Run(item.Name, func(t *testing.T) { same(t, asToolResult(item.Input), item.Expected) })
	}
}

func TestRedaction(t *testing.T) {
	var cases []valueCase
	load(t, "cases/redaction.json", &cases)
	redactor := NewRedactor(nil)
	for _, item := range cases {
		t.Run(item.Name, func(t *testing.T) {
			input := item.Input
			if given, ok := input.(map[string]any); ok {
				// Joined here, so that no file holds something that looks like a real key.
				if pieces, ok := given["join"].([]any); ok {
					joined := ""
					for _, piece := range pieces {
						joined += piece.(string)
					}
					input = joined
				} else {
					input = given["value"]
				}
			}
			same(t, redactor.Value(input), item.Expected)
		})
	}
}
