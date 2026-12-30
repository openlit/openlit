package genai

import (
	_ "embed"
	"encoding/json"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/dlclark/regexp2/v2"
	"go.opentelemetry.io/otel/attribute"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
)

//go:embed redaction.json
var sharedPatterns []byte

type pattern struct {
	label   string
	regex   *regexp2.Regexp
	needles []string
}

// Redactor replaces secrets and personal data with [REDACTED:<label>] in what is
// recorded. Calls to models and tools are never touched.
//
// The patterns are shared with the other SDKs, see sdk/shared. They look around for
// context, which Go's own regular expressions cannot.
type Redactor struct {
	patterns   []pattern
	secretKeys []string
}

const shortest = 6

// NewRedactor adds the app's own patterns, by their label, to the shared ones.
func NewRedactor(extra map[string]string) *Redactor {
	var shared struct {
		SecretKeys []string
		Patterns   []struct {
			Label, Regex string
			IgnoreCase   bool
			Needles      []string
		}
	}
	if err := json.Unmarshal(sharedPatterns, &shared); err != nil {
		slog.Error("openlit: could not read the redaction patterns", "error", err)
	}
	redactor := &Redactor{secretKeys: shared.SecretKeys}
	add := func(label, expression string, needles []string, options regexp2.RegexOptions) {
		regex, err := regexp2.Compile(expression, options)
		if err != nil {
			slog.Error("openlit: ignoring a redaction pattern", "label", label, "error", err)
			return
		}
		regex.MatchTimeout = time.Second
		for index, needle := range needles {
			needles[index] = strings.ToLower(needle)
		}
		redactor.patterns = append(redactor.patterns, pattern{label, regex, needles})
	}
	for _, item := range shared.Patterns {
		// ECMAScript, so that \d and \s mean what they do in the other SDKs.
		options := regexp2.RegexOptions(regexp2.ECMAScript)
		if item.IgnoreCase {
			options |= regexp2.IgnoreCase
		}
		add(item.Label, item.Regex, item.Needles, options)
	}
	for label, expression := range extra {
		add(label, expression, nil, regexp2.None)
	}
	return redactor
}

type match struct {
	start, end, order int
	label             string
}

// Text redacts one string.
func (r *Redactor) Text(text string) string {
	if len(text) < shortest {
		return text
	}
	// Looking for a fixed piece of a pattern first is what makes this fast.
	lowered := strings.ToLower(text)
	var found []match
	for order, pattern := range r.patterns {
		has := func(needle string) bool { return strings.Contains(lowered, needle) }
		if pattern.needles != nil && !slices.ContainsFunc(pattern.needles, has) {
			continue
		}
		item, err := pattern.regex.FindStringMatch(text)
		for ; item != nil && err == nil; item, err = pattern.regex.FindNextMatch(item) {
			if start, length := item.ByteRange(); length > 0 {
				found = append(found, match{start, start + length, order, pattern.label})
			}
		}
		if err != nil {
			// What could not be checked must not be recorded.
			return "[REDACTED:unchecked]"
		}
	}
	if len(found) == 0 {
		return text
	}
	slices.SortFunc(found, func(a, b match) int {
		if a.start != b.start {
			return a.start - b.start
		}
		if a.end != b.end {
			return b.end - a.end
		}
		return a.order - b.order
	})
	// Matches can overlap. Join those first, so that no tail of one is left.
	spans := found[:1]
	for _, item := range found[1:] {
		if last := &spans[len(spans)-1]; item.start < last.end {
			last.end = max(last.end, item.end)
		} else {
			spans = append(spans, item)
		}
	}
	cursor := 0
	var result strings.Builder
	for _, span := range spans {
		result.WriteString(text[cursor:span.start] + "[REDACTED:" + span.label + "]")
		cursor = span.end
	}
	return result.String() + text[cursor:]
}

// Value redacts the text anywhere inside a decoded JSON value, keeping its shape.
func (r *Redactor) Value(value any) any {
	switch value := value.(type) {
	case string:
		return r.Text(value)
	case json.Number:
		if redacted := r.Text(value.String()); redacted != value.String() {
			return redacted
		}
	case []any:
		result := make([]any, len(value))
		for index, item := range value {
			result[index] = r.Value(item)
		}
		return result
	case map[string]any:
		kind, isPart := value["type"]
		if kind == "blob" {
			return value
		}
		result := make(map[string]any, len(value))
		for key, item := range value {
			switch {
			case isPart && (key == "type" || key == "id"):
				result[key] = item
			case r.isSecret(key) && item != nil && item != "" && item != false:
				result[key] = "[REDACTED:secret]"
			default:
				result[r.Text(key)] = r.Value(item)
			}
		}
		return result
	}
	return value
}

func (r *Redactor) isSecret(key string) bool {
	name := strings.NewReplacer("_", "", "-", "").Replace(strings.ToLower(key))
	return name == "token" ||
		slices.ContainsFunc(r.secretKeys, func(secret string) bool { return strings.HasSuffix(name, secret) })
}

// identifiers end the names of attributes that are not text: hiding those would break
// up traces and dashboards.
var identifiers = []string{".id", ".name", ".model", ".version", ".version_hash", ".address"}

// Attribute redacts the value of one attribute.
func (r *Redactor) Attribute(item attribute.KeyValue) attribute.KeyValue {
	isSuffix := func(suffix string) bool { return strings.HasSuffix(string(item.Key), suffix) }
	if slices.ContainsFunc(identifiers, isSuffix) {
		return item
	}
	switch item.Value.Type() {
	case attribute.STRING:
		return item.Key.String(mapJSON(item.Value.AsString(), r.Value))
	case attribute.STRINGSLICE:
		values := item.Value.AsStringSlice()
		for index, value := range values {
			values[index] = r.Text(value)
		}
		return item.Key.StringSlice(values)
	}
	return item
}

// Attributes redacts a list of attributes, giving a new one.
func (r *Redactor) Attributes(items []attribute.KeyValue) []attribute.KeyValue {
	result := make([]attribute.KeyValue, len(items))
	for index, item := range items {
		result[index] = r.Attribute(item)
	}
	return result
}

// Span redacts what an exporter is about to send. It is for the spans of other
// instrumentations, as an operation redacts its own.
func (r *Redactor) Span(span sdktrace.ReadOnlySpan) sdktrace.ReadOnlySpan {
	redacted := redactedSpan{
		ReadOnlySpan: span, attributes: r.Attributes(span.Attributes()),
		events: slices.Clone(span.Events()), status: span.Status(),
	}
	redacted.status.Description = r.Text(redacted.status.Description)
	for index, event := range redacted.events {
		redacted.events[index].Attributes = r.Attributes(event.Attributes)
	}
	return redacted
}

type redactedSpan struct {
	sdktrace.ReadOnlySpan
	attributes []attribute.KeyValue
	events     []sdktrace.Event
	status     sdktrace.Status
}

func (s redactedSpan) Attributes() []attribute.KeyValue { return s.attributes }
func (s redactedSpan) Events() []sdktrace.Event         { return s.events }
func (s redactedSpan) Status() sdktrace.Status          { return s.status }

// mapJSON changes a text, or the value inside it if it is JSON.
func mapJSON(text string, change func(any) any) string {
	if trimmed := strings.TrimSpace(text); strings.HasPrefix(trimmed, "{") || strings.HasPrefix(trimmed, "[") {
		if value, err := Decode([]byte(text)); err == nil {
			return Encode(change(value))
		}
	}
	changed, _ := change(text).(string)
	return changed
}

// truncate shortens the text inside a value without breaking its structure.
func truncate(value any, limit int) any {
	switch value := value.(type) {
	case string:
		if runes := []rune(value); len(runes) > limit {
			return string(runes[:limit]) + "..."
		}
	case []any:
		result := make([]any, len(value))
		for index, item := range value {
			result[index] = truncate(item, limit)
		}
		return result
	case map[string]any:
		result := make(map[string]any, len(value))
		for key, item := range value {
			result[key] = truncate(item, limit)
		}
		return result
	}
	return value
}
