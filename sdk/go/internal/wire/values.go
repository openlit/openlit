package wire

import (
	"encoding/base64"
	"encoding/json"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"go.opentelemetry.io/otel/attribute"
	semconv "go.opentelemetry.io/otel/semconv/v1.41.0"

	"github.com/openlit/openlit/sdk/go/internal/genai"
)

type object = map[string]any

// get follows keys into a value. It gives nil when one is missing.
func get(value any, path ...string) any {
	for _, key := range path {
		fields, _ := value.(object)
		value = fields[key]
	}
	return value
}

// first gives the first of several keys that is there.
func first(value any, keys ...string) any {
	for _, key := range keys {
		if found := get(value, key); found != nil {
			return found
		}
	}
	return nil
}

func text(value any) string {
	found, _ := value.(string)
	return found
}

func list(value any) []any {
	found, _ := value.([]any)
	return found
}

func flag(value any) bool {
	return value == true || value == "true"
}

func number(value any) *float64 {
	var found float64
	var err error
	switch value := value.(type) {
	case json.Number:
		found, err = value.Float64()
	case string:
		found, err = strconv.ParseFloat(value, 64)
	default:
		return nil
	}
	if err != nil {
		return nil
	}
	return &found
}

func integer(value any) *int64 {
	found := number(value)
	if found == nil {
		return nil
	}
	whole := int64(*found)
	return &whole
}

// sum adds counts, or gives nil when none of them is known.
func sum(counts ...*int64) *int64 {
	var total *int64
	for _, count := range counts {
		if count == nil {
			continue
		}
		if total == nil {
			total = new(int64)
		}
		*total += *count
	}
	return total
}

func strs(value any) []string {
	if one := text(value); one != "" {
		return []string{one}
	}
	var found []string
	for _, item := range list(value) {
		if one := text(item); one != "" {
			found = append(found, one)
		}
	}
	return found
}

func floatOf(key attribute.Key, value any) attribute.KeyValue {
	if found := number(value); found != nil {
		return key.Float64(*found)
	}
	return attribute.KeyValue{}
}

func intOf(key attribute.Key, value any) attribute.KeyValue {
	if found := integer(value); found != nil {
		return key.Int64(*found)
	}
	return attribute.KeyValue{}
}

// server gives the attributes of a request's server.
func server(address *url.URL) []attribute.KeyValue {
	port, err := strconv.Atoi(address.Port())
	if err != nil {
		port = map[string]int{"http": 80}[address.Scheme]
		if port == 0 {
			port = 443
		}
	}
	return []attribute.KeyValue{semconv.ServerAddress(address.Hostname()), semconv.ServerPort(port)}
}

// readRequest gives a request's fields, sent as JSON or as a form. Files are left out.
func readRequest(request *http.Request, source io.Reader) object {
	kind, parameters, _ := mime.ParseMediaType(request.Header.Get("Content-Type"))
	if kind != "multipart/form-data" {
		data, _ := io.ReadAll(source)
		value, _ := genai.Decode(data)
		fields, _ := value.(object)
		if fields == nil {
			fields = object{}
			if items := list(value); items != nil {
				fields["items"] = items
			}
		}
		return fields
	}
	fields := object{}
	form := multipart.NewReader(source, parameters["boundary"])
	for {
		part, err := form.NextPart()
		if err != nil {
			return fields
		}
		if part.FileName() == "" {
			value, _ := io.ReadAll(part)
			fields[part.FormName()] = string(value)
		}
	}
}

// ContentParts reads what a message holds: a text, or a list of parts in the forms that
// OpenAI, Anthropic and the providers that follow them use.
func ContentParts(value any) []genai.Part {
	if said, ok := value.(string); ok {
		if said == "" {
			return nil
		}
		return []genai.Part{genai.Text(said)}
	}
	var parts []genai.Part
	for _, item := range list(value) {
		if part := contentPart(item); part != nil {
			parts = append(parts, part)
		}
	}
	return parts
}

func contentPart(item any) genai.Part {
	if said, ok := item.(string); ok {
		return genai.Text(said)
	}
	if said, ok := get(item, "text").(string); ok {
		return genai.Text(said)
	}
	if thought, ok := get(item, "thinking").(string); ok {
		return genai.Reasoning(thought)
	}
	kind := text(get(item, "type"))
	switch kind {
	case "tool_use":
		return genai.ToolCall(text(get(item, "id")), text(get(item, "name")), get(item, "input"))
	case "server_tool_use":
		name := text(get(item, "name"))
		return serverTool(name, name, text(get(item, "id")), item)
	case "tool_result":
		return genai.ToolResult(text(get(item, "tool_use_id")), get(item, "content"))
	}
	if image := first(item, "image_url", "imageUrl"); image != nil {
		address := text(image)
		if address == "" {
			address = text(get(image, "url"))
		}
		return imagePart(address)
	}
	return otherPart(kind, item)
}

// otherPart describes a part that is not text, without the bytes in it.
func otherPart(kind string, item any) genai.Part {
	mimeType := text(first(item, "mime_type", "mimeType"))
	if mimeType == "" {
		mimeType = text(get(item, "source", "media_type"))
	}
	switch kind {
	case "":
		return nil
	case "image", "audio", "input_audio", "video":
		return genai.Blob(strings.TrimPrefix(kind, "input_"), mimeType)
	case "resource_link":
		return genai.URI("document", mimeType, text(get(item, "uri")))
	}
	id := text(get(item, "file_id"))
	if id == "" {
		id = text(get(item, "file", "file_id"))
	}
	if id == "" {
		return genai.Part{"type": "_OTHER", "type_original": kind}
	}
	part := genai.Part{"type": "file", "modality": "document", "file_id": id}
	if mimeType != "" {
		part["mime_type"] = mimeType
	}
	return part
}

func imagePart(address string) genai.Part {
	if address == "" {
		return nil
	}
	data, isData := strings.CutPrefix(address, "data:")
	mimeType, encoded, isBase64 := strings.Cut(data, ";base64,")
	if !isData || !isBase64 {
		return genai.URI("image", "", address)
	}
	part := genai.Blob("image", mimeType)
	if _, err := base64.StdEncoding.DecodeString(encoded); err == nil {
		part["content"] = encoded
	}
	return part
}

// tools reads tool definitions, nested under "function" or flat.
func tools(value any) []genai.Tool {
	var found []genai.Tool
	for _, item := range list(value) {
		if nested, ok := get(item, "function").(object); ok {
			item = nested
		}
		if name := text(get(item, "name")); name != "" {
			found = append(found, genai.Tool{
				Type: "function", Name: name, Description: text(get(item, "description")),
				Parameters: first(item, "parameters", "input_schema", "inputSchema"),
			})
		}
	}
	return found
}
