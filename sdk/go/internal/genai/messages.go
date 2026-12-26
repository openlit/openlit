package genai

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
)

// Part is one piece of a message: text, a tool call, an image and so on.
type Part map[string]any

// Message is what one side said, in the form the GenAI conventions have for it.
type Message struct {
	Role         string `json:"role"`
	Parts        []Part `json:"parts"`
	FinishReason string `json:"finish_reason,omitempty"`
}

// Tool is a tool offered to a model.
type Tool struct {
	Type        string `json:"type"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	Parameters  any    `json:"parameters,omitempty"`
}

// Text makes a part of plain text.
func Text(text string) Part { return Part{"type": "text", "content": text} }

// Reasoning makes a part of what a model thought.
func Reasoning(text string) Part { return Part{"type": "reasoning", "content": text} }

// ToolCall makes a part for a tool a model wants to run. Arguments sent as JSON text
// are decoded.
func ToolCall(id, name string, arguments any) Part {
	part := Part{"type": "tool_call", "name": name}
	if arguments = Decoded(arguments); arguments != nil {
		part["arguments"] = arguments
	}
	return part.with("id", id)
}

// ToolResult makes a part for what a tool answered.
func ToolResult(id string, response any) Part {
	return Part{"type": "tool_call_response", "response": response}.with("id", id)
}

// Blob makes a part for data, without the data.
func Blob(modality, mimeType string) Part {
	return Part{"type": "blob", "modality": modality}.with("mime_type", mimeType)
}

// URI makes a part for something at an address.
func URI(modality, mimeType, uri string) Part {
	return Part{"type": "uri", "modality": modality, "uri": uri}.with("mime_type", mimeType)
}

func (p Part) with(key, value string) Part {
	if value != "" {
		p[key] = value
	}
	return p
}

// User makes the message of a bare prompt, or none if it is empty.
func User(prompt string) []Message {
	if prompt == "" {
		return nil
	}
	return []Message{{Role: "user", Parts: []Part{Text(prompt)}}}
}

var finishReasons = map[string]string{
	"tool_calls":         "tool_call",
	"function_call":      "tool_call",
	"tool_use":           "tool_call",
	"end_turn":           "stop",
	"stop_sequence":      "stop",
	"complete":           "stop",
	"max_tokens":         "length",
	"timeout":            "error",
	"safety":             "content_filter",
	"prohibited_content": "content_filter",
	"blocklist":          "content_filter",
	"spii":               "content_filter",
}

// FinishReason gives the conventions' name for why a model stopped.
func FinishReason(reason string) string {
	reason = strings.ToLower(reason)
	if known, ok := finishReasons[reason]; ok {
		return known
	}
	return reason
}

// Decoded parses a value that holds JSON as text. Other values come back as they are.
func Decoded(value any) any {
	text, ok := value.(string)
	if !ok {
		return value
	}
	if parsed, err := Decode([]byte(text)); err == nil {
		return parsed
	}
	return value
}

// Decode parses JSON. Numbers keep their digits, as float64 has room for only 15.
func Decode(data []byte) (any, error) {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		return nil, err
	}
	if _, err := decoder.Token(); err != io.EOF {
		return nil, errors.New("text after the JSON value")
	}
	return value, nil
}

// asToolResult puts a tool's result under "value", as the conventions have it, unless it
// is that way already.
func asToolResult(result any) any {
	result = Decoded(result)
	fields, _ := result.(map[string]any)
	known := 0
	for _, key := range []string{"value", "parts"} {
		if _, ok := fields[key]; ok {
			known++
		}
	}
	if known > 0 && known == len(fields) {
		return result
	}
	return map[string]any{"value": result}
}

// Encode writes JSON the way the other SDKs do, which is without escaping HTML.
func Encode(value any) string {
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return ""
	}
	return strings.TrimSuffix(buffer.String(), "\n")
}

// ToolResultOf puts together what a tool answered in content blocks, and the structured
// value that can come next to them.
func ToolResultOf(parts []Part, value any) any {
	result := map[string]any{}
	if value != nil {
		result["value"] = value
	}
	if len(parts) > 0 {
		result["parts"] = parts
	}
	return result
}

// AsText writes any value: text as it is, others as JSON.
func AsText(value any) string {
	switch value := value.(type) {
	case nil:
		return ""
	case string:
		return value
	case error:
		return value.Error()
	}
	if encoded := Encode(value); encoded != "" {
		return encoded
	}
	return fmt.Sprint(value)
}
