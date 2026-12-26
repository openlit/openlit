package genai

import (
	"crypto/sha1" //nolint:gosec // A fingerprint, not a secret.
	"encoding/hex"
	"encoding/json"
	"math"
	"slices"
	"strings"
)

// Definition is what makes an agent behave as it does.
type Definition struct {
	System      []Part
	Tools       []Tool
	Model       string
	Provider    string
	Temperature *float64
	TopP        *float64
	MaxTokens   *int64
}

// VersionHash fingerprints an agent, so that a change to it shows up as a new version.
// Every SDK has to get the same result: see sdk/shared/cases/version_hash.json.
func VersionHash(definition Definition) string {
	type tool struct {
		Name   string `json:"n"`
		Schema any    `json:"s"`
	}
	tools := []tool{}
	for _, item := range definition.Tools {
		if item.Name != "" {
			tools = append(tools, tool{item.Name, plain(item.Parameters)})
		}
	}
	slices.SortStableFunc(tools, func(a, b tool) int { return strings.Compare(a.Name, b.Name) })
	payload := map[string]any{
		"sp":    strings.Join(strings.Fields(systemText(definition.System)), " "),
		"tools": tools,
		"model": definition.Model,
		"cfg": map[string]any{
			"temperature": rounded(definition.Temperature),
			"top_p":       rounded(definition.TopP),
			"max_tokens":  definition.MaxTokens,
			"provider":    definition.Provider,
		},
	}
	sum := sha1.Sum([]byte(canonical(payload))) //nolint:gosec // As above.
	return hex.EncodeToString(sum[:])[:16]
}

// plain reads a schema as JavaScript does, which writes 1.0 as 1.
func plain(schema any) any {
	var value any
	if json.Unmarshal([]byte(Encode(schema)), &value) != nil {
		return schema
	}
	return value
}

// lineSeparators undoes the one escape that Go adds to JSON and the others do not.
var lineSeparators = strings.NewReplacer(`\\`, `\\`, `\u2028`, "\u2028", `\u2029`, "\u2029")

func canonical(value any) string { return lineSeparators.Replace(Encode(value)) }

// systemText writes the parts of a system prompt. The order of their keys is part of
// the hash: type, content, then the rest by name.
func systemText(parts []Part) string {
	if len(parts) == 0 {
		return ""
	}
	var text strings.Builder
	for index, part := range parts {
		text.WriteString([]string{"[", ","}[min(index, 1)])
		keys := make([]string, 0, len(part))
		for key := range part {
			keys = append(keys, key)
		}
		rank := func(key string) string {
			return map[string]string{"type": "\x00", "content": "\x01"}[key] + key
		}
		slices.SortFunc(keys, func(a, b string) int { return strings.Compare(rank(a), rank(b)) })
		for position, key := range keys {
			text.WriteString([]string{"{", ","}[min(position, 1)])
			text.WriteString(canonical(key) + ":" + canonical(part[key]))
		}
		text.WriteString("}")
	}
	return text.String() + "]"
}

func rounded(value *float64) any {
	if value == nil || math.IsNaN(*value) {
		return nil
	}
	return math.Round(*value*1000) / 1000
}
