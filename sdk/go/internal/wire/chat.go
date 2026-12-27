package wire

import (
	"maps"
	"slices"
	"strings"

	"go.opentelemetry.io/otel/attribute"
	semconv "go.opentelemetry.io/otel/semconv/v1.41.0"

	"github.com/openlit/openlit/sdk/go/internal/genai"
)

// chatRequest is a request to a model in OpenAI's shape, which others are turned into.
type chatRequest struct {
	operation string
	model     string
	// settings has the sampling settings by the names OpenAI gives them.
	settings object
	system   []genai.Part
	input    []genai.Message
	tools    []genai.Tool
	extra    []attribute.KeyValue
}

// start begins recording a call to a model. fallback names the provider when the address
// does not. A request to an unknown server that names no model may be for anything.
func (c *exchange) start(kind genai.Kind, fallback string, request chatRequest) {
	if c.provider == "" && request.model == "" || !c.from(fallback) {
		return
	}
	settings := request.settings
	attributes := append(server(c.URL),
		semconv.GenAIProviderNameKey.String(c.provider),
		semconv.GenAIRequestModelKey.String(request.model),
		floatOf(semconv.GenAIRequestTemperatureKey, get(settings, "temperature")),
		floatOf(semconv.GenAIRequestTopPKey, first(settings, "top_p", "p")),
		intOf(semconv.GenAIRequestTopKKey, first(settings, "top_k", "k")),
		intOf(semconv.GenAIRequestMaxTokensKey, first(settings, "max_completion_tokens", "max_tokens")),
		floatOf(semconv.GenAIRequestFrequencyPenaltyKey, get(settings, "frequency_penalty")),
		floatOf(semconv.GenAIRequestPresencePenaltyKey, get(settings, "presence_penalty")),
		intOf(semconv.GenAIRequestSeedKey, first(settings, "seed", "random_seed")),
		semconv.GenAIRequestStopSequencesKey.StringSlice(strs(first(settings, "stop", "stop_sequences"))),
		genai.RequestReasoning.String(text(get(settings, "reasoning_effort"))),
		genai.RequestServiceTier.String(text(get(settings, "service_tier"))),
	)
	if choices := integer(get(settings, "n")); choices != nil && *choices != 1 {
		attributes = append(attributes, semconv.GenAIRequestChoiceCountKey.Int64(*choices))
	}
	if c.stream {
		attributes = append(attributes, semconv.GenAIRequestStream(true))
	}
	c.op = genai.Start(c.Context(), kind, request.operation, request.model, append(attributes, request.extra...)...)
	if c.op != nil {
		c.op.System, c.op.Input, c.op.Tools = request.system, request.input, request.tools
		c.op.Describe()
	}
}

// messageParts reads everything one message in OpenAI's shape carries.
func messageParts(message any) []genai.Part {
	var parts []genai.Part
	if thought := text(first(message, "reasoning_content", "reasoning")); thought != "" {
		parts = append(parts, genai.Reasoning(thought))
	}
	if get(message, "role") == "tool" {
		parts = append(parts, genai.ToolResult(text(get(message, "tool_call_id")), get(message, "content")))
	} else {
		parts = append(parts, ContentParts(get(message, "content"))...)
	}
	for _, call := range list(get(message, "tool_calls")) {
		parts = append(parts, genai.ToolCall(text(get(call, "id")),
			text(get(call, "function", "name")), get(call, "function", "arguments")))
	}
	return parts
}

// inputMessages reads a request's messages, or a bare prompt.
func inputMessages(value any) []genai.Message {
	if prompt := text(value); prompt != "" {
		return genai.User(prompt)
	}
	var messages []genai.Message
	for _, item := range list(value) {
		if role := text(get(item, "role")); role != "" {
			messages = append(messages, genai.Message{Role: role, Parts: messageParts(item)})
		}
	}
	return messages
}

// outputType is what gen_ai.output.type calls a response format.
func outputType(format any) attribute.KeyValue {
	kind := text(get(format, "type"))
	if kind == "json_object" || kind == "json_schema" {
		kind = "json"
	}
	return semconv.GenAIOutputTypeKey.String(kind)
}

// openaiUsage reads token counts. Input tokens include the cached ones.
func openaiUsage(usage any) genai.Usage {
	cached := integer(get(usage, "prompt_tokens_details", "cached_tokens"))
	if cached == nil {
		cached = integer(get(usage, "cache_read_input_tokens"))
	}
	return genai.Usage{
		Input:      integer(get(usage, "prompt_tokens")),
		Output:     integer(get(usage, "completion_tokens")),
		CacheRead:  cached,
		CacheWrite: integer(get(usage, "cache_created_input_tokens")),
		Reasoning:  integer(get(usage, "completion_tokens_details", "reasoning_tokens")),
	}
}

func setResponse(op *genai.Operation, response any) {
	op.Set(
		semconv.GenAIResponseIDKey.String(text(get(response, "id"))),
		semconv.GenAIResponseModelKey.String(text(get(response, "model"))),
		genai.ResponseServiceTier.String(text(get(response, "service_tier"))),
		semconv.OpenAIResponseSystemFingerprint(text(get(response, "system_fingerprint"))),
	)
}

// answer is a message being put together, whole or from the pieces of a stream.
type answer struct {
	reasoning, text strings.Builder
	// others are parts that are neither text nor tool calls.
	others []genai.Part
	tools  map[int]*streamedTool
	finish string
	role   string
}

type streamedTool struct {
	id, name  string
	arguments strings.Builder
	decoded   any
}

func (a *answer) tool(index int) *streamedTool {
	if a.tools == nil {
		a.tools = map[int]*streamedTool{}
	}
	if a.tools[index] == nil {
		a.tools[index] = &streamedTool{}
	}
	return a.tools[index]
}

// toolOf finds the tool call that a piece belongs to. Some providers do not number them.
func (a *answer) toolOf(call any) *streamedTool {
	if index := integer(get(call, "index")); index != nil {
		return a.tool(int(*index))
	}
	id, last := text(get(call, "id")), -1
	for index, tool := range a.tools {
		if id != "" && tool.id == id {
			return tool
		}
		last = max(last, index)
	}
	if last < 0 || id != "" || text(get(call, "function", "name")) != "" {
		last++
	}
	return a.tool(last)
}

func (a *answer) addParts(parts []genai.Part) (output bool) {
	for _, part := range parts {
		output = output || saysSomething(part)
		said, _ := part["content"].(string)
		switch part["type"] {
		case "text":
			a.text.WriteString(said)
		case "reasoning":
			a.reasoning.WriteString(said)
		default:
			a.others = append(a.others, part)
		}
	}
	return output
}

func saysSomething(part genai.Part) bool {
	said, isText := part["content"].(string)
	return !isText || said != ""
}

// addMessage takes in a message in OpenAI's shape, or what a stream adds to one.
func (a *answer) addMessage(message any) (output bool) {
	if role := text(get(message, "role")); role != "" {
		a.role = role
	}
	thought := text(first(message, "reasoning_content", "reasoning"))
	a.reasoning.WriteString(thought)
	output = a.addParts(ContentParts(get(message, "content"))) || thought != "" ||
		text(get(message, "refusal")) != "" || text(first(get(message, "audio"), "data", "transcript")) != ""
	for _, call := range list(get(message, "tool_calls")) {
		tool := a.toolOf(call)
		if tool.id == "" {
			tool.id = text(get(call, "id"))
		}
		if tool.name == "" {
			tool.name = text(get(call, "function", "name"))
			output = output || tool.name != ""
		}
		arguments := get(call, "function", "arguments")
		tool.addArguments(arguments)
		output = output || arguments != nil && arguments != ""
	}
	return output
}

func (t *streamedTool) addArguments(arguments any) {
	if piece, ok := arguments.(string); ok {
		t.arguments.WriteString(piece)
	} else if arguments != nil {
		t.decoded = arguments
	}
}

func (a *answer) message() genai.Message {
	var parts []genai.Part
	if a.reasoning.Len() > 0 {
		parts = append(parts, genai.Reasoning(a.reasoning.String()))
	}
	if a.text.Len() > 0 {
		parts = append(parts, genai.Text(a.text.String()))
	}
	parts = append(parts, a.others...)
	for _, index := range slices.Sorted(maps.Keys(a.tools)) {
		tool := a.tools[index]
		arguments := tool.decoded
		if tool.arguments.Len() > 0 {
			arguments = tool.arguments.String()
		}
		parts = append(parts, genai.ToolCall(tool.id, tool.name, arguments))
	}
	role := a.role
	if role == "" {
		role = "assistant"
	}
	return genai.Message{Role: role, Parts: parts, FinishReason: a.finish}
}

// answers are the choices of a response, by their index.
type answers map[int]*answer

func (a answers) at(index int) *answer {
	if a[index] == nil {
		a[index] = &answer{}
	}
	return a[index]
}

func (a answers) messages() []genai.Message {
	messages := make([]genai.Message, 0, len(a))
	for _, index := range slices.Sorted(maps.Keys(a)) {
		messages = append(messages, a[index].message())
	}
	return messages
}

// chatReader reads responses in OpenAI's shape. Others give it theirs in that shape.
type chatReader struct {
	convert  func(object) object
	response object
	answers  answers
}

func newChatReader(convert func(object) object) *chatReader {
	return &chatReader{convert: convert, response: object{}, answers: answers{}}
}

func (r *chatReader) add(event object) (output bool) {
	if r.convert != nil {
		event = r.convert(event)
	}
	for _, key := range []string{"id", "model", "service_tier", "system_fingerprint"} {
		if text(r.response[key]) == "" && event[key] != nil {
			r.response[key] = event[key]
		}
	}
	if event["usage"] != nil {
		r.response["usage"] = event["usage"]
	} else if r.response["usage"] == nil {
		// Groq's streams have it under a key of their own.
		r.response["usage"] = get(event, "x_groq", "usage")
	}
	for _, choice := range list(event["choices"]) {
		index := 0
		if given := integer(get(choice, "index")); given != nil {
			index = int(*given)
		}
		answer := r.answers.at(index)
		if finish := text(get(choice, "finish_reason")); finish != "" {
			answer.finish = genai.FinishReason(finish)
		}
		message := first(choice, "message", "delta")
		if message == nil {
			message = object{"content": get(choice, "text")}
		}
		output = answer.addMessage(message) || output
	}
	return output
}

func (r *chatReader) finish(op *genai.Operation) {
	setResponse(op, r.response)
	op.Usage = openaiUsage(r.response["usage"])
	op.Output = r.answers.messages()
}
