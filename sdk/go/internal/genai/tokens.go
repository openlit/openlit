package genai

import (
	_ "embed"
	"encoding/json"
	"log/slog"
	"math"
	"regexp"
	"slices"
	"strings"
	"sync"

	semconv "go.opentelemetry.io/otel/semconv/v1.41.0"
)

//go:embed tokens.json
var sharedTokens []byte

// tokenizer estimates token counts for the calls whose provider gives none.
//
// Every kind of character has a weight, fitted to what the tokenizers of OpenAI and
// Anthropic make of it. sdk/shared/tokens.json has them, for all SDKs.
type tokenizer struct {
	Characters ordered
	Models     []tokenSize
}

type tokenSize struct {
	Match                                       string
	Weights                                     []float64
	Request, Message, ToolCall, Tools, ToolText float64
	// ParallelCall is for each call after the first in one answer.
	ParallelCall float64

	matches *regexp.Regexp
}

// ordered has the expressions of a JSON object, in the order they are written in.
type ordered []*regexp.Regexp

func (o *ordered) UnmarshalJSON(data []byte) error {
	decoder := json.NewDecoder(strings.NewReader(string(data)))
	for index := 0; ; index++ {
		token, err := decoder.Token()
		if err != nil {
			return err
		}
		if token == json.Delim('}') {
			return nil
		}
		// After the opening brace come a name and an expression in turn.
		if text, ok := token.(string); ok && index%2 == 0 {
			expression, err := regexp.Compile(text)
			if err != nil {
				return err
			}
			*o = append(*o, expression)
		}
	}
}

var loadTokenizer = sync.OnceValue(func() *tokenizer {
	loaded := &tokenizer{}
	err := json.Unmarshal(sharedTokens, loaded)
	for index := range loaded.Models {
		size := &loaded.Models[index]
		if err == nil {
			size.matches, err = regexp.Compile(size.Match)
		}
	}
	if err != nil {
		slog.Error("openlit: could not read how to count tokens", "error", err)
		return nil
	}
	return loaded
})

// estimate gives the usage of a call with what is missing filled in, and whether any was.
func (o *Operation) estimate() (Usage, bool) {
	usage := o.Usage
	_, priced := o.attributes[UsageCost]
	if o.settings.DisableTokenEstimates || priced || !isModelCall(o.operation) ||
		usage.Input != nil && usage.Output != nil {
		return usage, false
	}
	input, output, ok := estimateTokens(o.text(semconv.GenAIRequestModelKey), o.System, o.Input, o.Output, o.Tools)
	if !ok {
		return usage, false
	}
	if usage.Input == nil {
		usage.Input = &input
	}
	if usage.Output == nil {
		usage.Output = &output
	}
	return usage, true
}

// estimateTokens counts a request and its answer, if both are known text.
func estimateTokens(model string, system []Part, given, said []Message, tools []Tool) (input, output int64, ok bool) {
	asked, answered := partsOf(given), partsOf(said)
	hasText, calls := false, 0
	for _, part := range answered {
		text, _ := part.text()
		hasText = hasText || text != ""
		if part["type"] == "tool_call" {
			calls++
		}
	}
	if len(asked) == 0 || !hasText {
		return 0, 0, false
	}
	for _, part := range slices.Concat(system, asked, answered) {
		// Images and sound have tokens that no text tells.
		if _, ok := part.text(); !ok {
			return 0, 0, false
		}
	}
	tokenizer := loadTokenizer()
	if tokenizer == nil {
		return 0, 0, false
	}
	model = strings.ToLower(model)
	size := tokenizer.Models[slices.IndexFunc(tokenizer.Models, func(size tokenSize) bool {
		return size.matches.MatchString(model)
	})]
	messages := len(given)
	if len(system) > 0 {
		messages++
	}
	// The conversions keep the compiler from fusing steps, which rounds differently.
	total := size.Request + float64(float64(messages)*size.Message) +
		tokenizer.parts(size, asked) + tokenizer.parts(size, system)
	if len(tools) > 0 {
		var described []string
		for _, tool := range tools {
			described = append(described, tool.Name, tool.Description, AsText(tool.Parameters))
		}
		total += size.Tools + float64(tokenizer.count(size, described)*size.ToolText)
	}
	answer := tokenizer.parts(size, answered) + float64(float64(max(calls-1, 0))*size.ParallelCall)
	return int64(math.Floor(total + 0.5)), int64(math.Floor(answer + 0.5)), true
}

func partsOf(messages []Message) (parts []Part) {
	for _, message := range messages {
		parts = append(parts, message.Parts...)
	}
	return parts
}

func (t *tokenizer) parts(size tokenSize, parts []Part) float64 {
	texts, calls := make([]string, len(parts)), 0
	for index, part := range parts {
		texts[index], _ = part.text()
		if kind, _ := part["type"].(string); strings.HasPrefix(kind, "tool_call") {
			calls++
		}
	}
	return t.count(size, texts) + float64(float64(calls)*size.ToolCall)
}

func (t *tokenizer) count(size tokenSize, texts []string) float64 {
	texts = slices.DeleteFunc(texts, func(text string) bool { return text == "" })
	text, total := strings.Join(texts, "\n"), 0.0
	for index, kind := range t.Characters {
		total += float64(float64(len(kind.FindAllStringIndex(text, -1))) * size.Weights[index])
	}
	return total
}

// text gives the text of a part, and false if it is something else.
func (p Part) text() (string, bool) {
	switch p["type"] {
	case "tool_call":
		return AsText(p["name"]) + "\n" + AsText(p["arguments"]), true
	case "tool_call_response":
		return AsText(p["response"]), true
	case "blob":
		return "", false
	}
	text, ok := p["content"].(string)
	return text, ok
}
