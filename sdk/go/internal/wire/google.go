package wire

import (
	"regexp"
	"strings"

	"go.opentelemetry.io/otel/attribute"
	semconv "go.opentelemetry.io/otel/semconv/v1.41.0"

	"github.com/openlit/openlit/sdk/go/internal/genai"
)

const gemini = "gcp.gemini"

// googleRoute recognises /models/<model>:<action>.
func googleRoute(model, action string) starter {
	switch action {
	case "generateContent":
		return func(call *exchange) { googleGenerate(call, model, false) }
	case "streamGenerateContent":
		return func(call *exchange) { googleGenerate(call, model, true) }
	case "embedContent", "batchEmbedContents":
		return func(call *exchange) { googleEmbed(call, model) }
	case "predict", "predictLongRunning":
		return func(call *exchange) { googlePredict(call, model) }
	case "rawPredict", "streamRawPredict":
		// Anthropic's models on Vertex AI.
		return func(call *exchange) {
			call.stream = call.stream || action == "streamRawPredict"
			call.startMessage(model)
		}
	}
	return nil
}

// googleParts reads the parts of a message in the form Google's APIs share.
func googleParts(content any) []genai.Part {
	items := list(get(content, "parts"))
	if items == nil && get(content, "text") != nil {
		items = []any{content}
	}
	var parts []genai.Part
	for _, item := range items {
		if said, ok := get(item, "text").(string); ok {
			switch {
			case said == "":
			case flag(get(item, "thought")):
				parts = append(parts, genai.Reasoning(said))
			default:
				parts = append(parts, genai.Text(said))
			}
		} else if call := get(item, "functionCall"); call != nil {
			parts = append(parts, genai.ToolCall(text(get(call, "id")), text(get(call, "name")), get(call, "args")))
		} else if answer := get(item, "functionResponse"); answer != nil {
			parts = append(parts, genai.ToolResult(text(get(answer, "id")), get(answer, "response")))
		} else if data := get(item, "inlineData"); data != nil {
			part := genai.Blob(modality(data), text(get(data, "mimeType")))
			if encoded := text(get(data, "data")); encoded != "" {
				part["content"] = encoded
			}
			parts = append(parts, part)
		} else if file := get(item, "fileData"); file != nil {
			parts = append(parts, genai.URI(modality(file), text(get(file, "mimeType")), text(get(file, "fileUri"))))
		}
	}
	return parts
}

func modality(file any) string {
	kind, _, _ := strings.Cut(text(get(file, "mimeType")), "/")
	if kind == "" {
		return "document"
	}
	return kind
}

// jsonSchema spells types as JSON Schema does. Google's clients send them in capitals.
func jsonSchema(value any) any {
	switch value := value.(type) {
	case []any:
		result := make([]any, len(value))
		for index, item := range value {
			result[index] = jsonSchema(item)
		}
		return result
	case object:
		result := make(object, len(value))
		for key, item := range value {
			if kind := text(item); key == "type" && kind == strings.ToUpper(kind) && kind != "" {
				result[key] = strings.ToLower(kind)
			} else {
				result[key] = jsonSchema(item)
			}
		}
		return result
	}
	return value
}

func googleGenerate(call *exchange, model string, stream bool) {
	body, config := call.body, call.body["generationConfig"]
	call.stream = stream
	settings := object{
		"temperature": get(config, "temperature"), "top_p": get(config, "topP"), "top_k": get(config, "topK"),
		"max_tokens": get(config, "maxOutputTokens"), "stop": get(config, "stopSequences"),
		"frequency_penalty": get(config, "frequencyPenalty"), "presence_penalty": get(config, "presencePenalty"),
		"seed": get(config, "seed"), "n": get(config, "candidateCount"),
	}
	var input []genai.Message
	for _, content := range list(body["contents"]) {
		role := or(get(content, "role"), "user")
		if role == "model" {
			role = "assistant"
		}
		input = append(input, genai.Message{Role: role, Parts: googleParts(content)})
	}
	var offered []any
	for _, tool := range list(body["tools"]) {
		for _, function := range list(get(tool, "functionDeclarations")) {
			offered = append(offered, object{
				"name": get(function, "name"), "description": get(function, "description"),
				"parameters": jsonSchema(first(function, "parameters", "parametersJsonSchema")),
			})
		}
	}
	kind := map[string]string{"application/json": "json", "text/plain": "text"}[text(get(config, "responseMimeType"))]
	call.start(genai.KindInference, gemini, chatRequest{
		operation: genai.GenerateContent, model: model, settings: settings,
		system: googleParts(body["systemInstruction"]), input: input, tools: tools(offered),
		extra: []attribute.KeyValue{semconv.GenAIOutputTypeKey.String(kind)},
	})
	call.reader = &generateReader{response: object{}, answers: map[int]*genai.Message{}}
}

// generateReader puts a response together, which may come in chunks of the same shape.
type generateReader struct {
	response object
	answers  map[int]*genai.Message
	count    int
}

func (r *generateReader) add(event object) (output bool) {
	if items := list(event["items"]); items != nil {
		// A stream that was asked for as one list.
		for _, item := range items {
			if chunk, ok := item.(object); ok {
				output = r.add(chunk) || output
			}
		}
		return output
	}
	for _, key := range []string{"responseId", "modelVersion", "usageMetadata"} {
		if event[key] != nil {
			r.response[key] = event[key]
		}
	}
	for _, candidate := range list(event["candidates"]) {
		index := 0
		if given := integer(get(candidate, "index")); given != nil {
			index = int(*given)
		}
		answer := r.answers[index]
		if answer == nil {
			answer = &genai.Message{Role: "assistant"}
			r.answers[index] = answer
			r.count = max(r.count, index+1)
		}
		if reason := text(get(candidate, "finishReason")); reason != "" {
			answer.FinishReason = genai.FinishReason(reason)
		}
		for _, part := range googleParts(get(candidate, "content")) {
			output = output || saysSomething(part)
			answer.Parts = joined(answer.Parts, part)
		}
	}
	return output
}

// joined adds a part, or what it says to the last one if that is of the same kind.
func joined(parts []genai.Part, part genai.Part) []genai.Part {
	said, isText := part["content"].(string)
	if isText && len(parts) > 0 && parts[len(parts)-1]["type"] == part["type"] {
		last := parts[len(parts)-1]
		before, _ := last["content"].(string)
		last["content"] = before + said
		return parts
	}
	return append(parts, part)
}

func (r *generateReader) finish(op *genai.Operation) {
	op.Set(
		semconv.GenAIResponseIDKey.String(text(r.response["responseId"])),
		semconv.GenAIResponseModelKey.String(text(r.response["modelVersion"])),
	)
	usage := r.response["usageMetadata"]
	thoughts := integer(get(usage, "thoughtsTokenCount"))
	op.Usage = genai.Usage{
		Input: integer(get(usage, "promptTokenCount")),
		// Google counts thinking apart, and bills it as output.
		Output:    sum(integer(get(usage, "candidatesTokenCount")), thoughts),
		CacheRead: integer(get(usage, "cachedContentTokenCount")),
		Reasoning: thoughts,
	}
	for index := range r.count {
		if answer := r.answers[index]; answer != nil {
			op.Output = append(op.Output, *answer)
		}
	}
}

func googleEmbed(call *exchange, model string) {
	request := any(call.body)
	if requests := list(call.body["requests"]); len(requests) > 0 {
		request = requests[0]
	}
	call.startEmbeddings(gemini, embedding{
		model: model, dimensions: first(request, "outputDimensionality", "output_dimensionality"),
	}, func(response object) (string, any) { return "", get(response, "usageMetadata", "promptTokenCount") })
}

// googlePredict records what Google has under one name: images, video and, on Vertex AI,
// embeddings.
func googlePredict(call *exchange, model string) {
	instances, parameters := list(call.body["instances"]), call.body["parameters"]
	if len(instances) == 0 {
		return
	}
	prompt := text(get(instances[0], "prompt"))
	switch {
	case strings.Contains(model, "embedding") || strings.Contains(model, "gecko"):
		call.startEmbeddings("gcp.vertex_ai", embedding{model: model, dimensions: get(parameters, "outputDimensionality")},
			func(response object) (string, any) { return "", nil })
		call.without = nil
		call.reader = read(func(op *genai.Operation, response object) {
			for _, prediction := range list(response["predictions"]) {
				op.Usage.Input = sum(op.Usage.Input, integer(get(prediction, "embeddings", "statistics", "token_count")))
			}
		})
	case strings.HasPrefix(model, "imagen"):
		call.without = []string{"predictions"}
		call.startMedia(gemini, media{"image", model, prompt}, read(func(*genai.Operation, object) {}))
		count := 1.0
		if given := number(get(parameters, "sampleCount")); given != nil {
			count = *given
		}
		if call.op != nil {
			call.op.SetCost(call.op.Pricing().Image(model, "1024x1024", "standard", count))
		}
	case strings.HasPrefix(model, "veo"):
		call.startMedia(gemini, media{"video", model, prompt}, read(func(*genai.Operation, object) {}))
		if seconds := number(get(parameters, "durationSeconds")); seconds != nil && call.op != nil {
			call.op.SetCost(call.op.Pricing().Video(*seconds, model))
		}
	}
}

// The Interactions API keeps a conversation, or the work of an agent, for the app.

var interactionReasons = map[string]string{
	"budget_exceeded": "length", "cancelled": "error", "completed": "stop",
	"failed": "error", "incomplete": "length", "requires_action": "tool_call",
}

// googleTool matches what Google runs itself: a pair of steps, a call and its result.
var googleTool = regexp.MustCompile(
	`^(code_execution|file_search|google_maps|google_search|mcp_server_tool|processing|retrieval|url_context)_(call|result)$`)

func interactionContent(item any) []genai.Part {
	if said, ok := item.(string); ok {
		return []genai.Part{genai.Text(said)}
	}
	if said, ok := get(item, "text").(string); ok {
		return []genai.Part{genai.Text(said)}
	}
	kind, mimeType := text(get(item, "type")), text(get(item, "mime_type"))
	switch kind {
	case "audio", "document", "image", "video":
		if uri := text(get(item, "uri")); uri != "" {
			return []genai.Part{genai.URI(kind, mimeType, uri)}
		}
		return []genai.Part{genai.Blob(kind, mimeType)}
	}
	return nil
}

func interactionStep(item any) []genai.Part {
	kind := text(get(item, "type"))
	switch kind {
	case "function_call":
		return []genai.Part{genai.ToolCall(text(get(item, "id")), text(get(item, "name")), get(item, "arguments"))}
	case "function_result":
		return []genai.Part{genai.ToolResult(text(get(item, "call_id")), get(item, "result"))}
	case "user_input", "model_output":
		var parts []genai.Part
		for _, content := range list(get(item, "content")) {
			parts = append(parts, interactionContent(content)...)
		}
		return parts
	}
	found := googleTool.FindStringSubmatch(kind)
	if found == nil {
		return interactionContent(item)
	}
	tool := found[1]
	if tool == "mcp_server_tool" {
		tool = "mcp"
	}
	if found[2] == "call" {
		return []genai.Part{serverTool(tool, or(get(item, "name"), tool), text(get(item, "id")), item)}
	}
	part := genai.Part{"type": "server_tool_call_response", "server_tool_call_response": serverToolPayload(tool, item)}
	if id := text(get(item, "call_id")); id != "" {
		part["id"] = id
	}
	return []genai.Part{part}
}

func interactionOutput(interaction any) []genai.Part {
	var parts []genai.Part
	for _, step := range list(get(interaction, "steps")) {
		if kind := text(get(step, "type")); kind != "user_input" && kind != "function_result" {
			parts = append(parts, interactionStep(step)...)
		}
	}
	if said := text(get(interaction, "output_text")); said != "" {
		for _, part := range parts {
			if part["type"] == "text" {
				return parts
			}
		}
		parts = append(parts, genai.Text(said))
	}
	return parts
}

func googleInteraction(call *exchange) {
	body := call.body
	settings, _ := body["generation_config"].(object)
	settings = object{
		"temperature": settings["temperature"], "top_p": settings["top_p"], "top_k": settings["top_k"],
		"seed": settings["seed"], "stop": settings["stop_sequences"], "max_tokens": settings["max_output_tokens"],
	}
	input := list(body["input"])
	if input == nil && body["input"] != nil {
		input = []any{body["input"]}
	}
	var parts []genai.Part
	for _, item := range input {
		parts = append(parts, interactionStep(item)...)
	}
	kind, operation, agent := genai.KindInference, genai.Chat, text(body["agent"])
	if agent != "" {
		kind, operation = genai.KindRemoteAgent, genai.InvokeAgent
	}
	var messages []genai.Message
	if parts != nil {
		messages = []genai.Message{{Role: "user", Parts: parts}}
	}
	call.start(kind, gemini, chatRequest{
		operation: operation, model: text(body["model"]), settings: settings, input: messages,
		system: interactionContent(body["system_instruction"]), tools: tools(body["tools"]),
		extra: []attribute.KeyValue{
			semconv.GenAIAgentName(agent),
			genai.RequestPreviousID.String(text(body["previous_interaction_id"])),
			interactionType(body),
		},
	})
	call.reader = newInteractionReader(func(op *genai.Operation, r *interactionReader) {
		if kind == genai.KindInference {
			setResponse(op, r.interaction)
		}
		total := func(keys ...string) (total *int64) {
			for _, usage := range r.usages {
				for _, key := range keys {
					total = sum(total, integer(get(usage, key)))
				}
			}
			return total
		}
		op.Usage = genai.Usage{
			Input: total("total_input_tokens"), Output: total("total_output_tokens", "total_thought_tokens"),
			CacheRead: total("total_cached_tokens"), Reasoning: total("total_thought_tokens"),
		}
		op.Output = r.output()
	})
}

// interactionType is what gen_ai.output.type calls the format that was asked for.
func interactionType(body object) attribute.KeyValue {
	format := text(first(body["response_format"], "mime_type", "type"))
	if format == "" {
		format = text(body["response_mime_type"])
	}
	kind := ""
	switch {
	case strings.Contains(format, "json"),
		strings.Contains(" object array string number integer boolean null ", " "+format+" ") && format != "":
		kind = "json"
	case strings.HasPrefix(format, "text"):
		kind = "text"
	case strings.HasPrefix(format, "image"):
		kind = "image"
	case strings.HasPrefix(format, "audio"):
		kind = "speech"
	}
	return semconv.GenAIOutputTypeKey.String(kind)
}

func fetchInteraction(call *exchange, id string) {
	call.startFetch(gemini, id, call.URL.Query().Get("last_event_id"))
	call.reader = newInteractionReader(func(op *genai.Operation, r *interactionReader) {
		status := text(get(r.interaction, "status"))
		if status == "budget_exceeded" {
			status = "incomplete"
		}
		op.Set(
			semconv.GenAIResponseModelKey.String(text(get(r.interaction, "model"))),
			genai.ResponseStatus.String(status),
		)
		if instruction := get(r.interaction, "system_instruction"); instruction != nil {
			op.System = interactionContent(instruction)
		}
		op.Tools = tools(get(r.interaction, "tools"))
		op.Output = r.output()
		// OpenTelemetry's own instrumentation has the reason on the span only.
		for index, message := range op.Output {
			if message.FinishReason != "" {
				op.Set(semconv.GenAIResponseFinishReasons(message.FinishReason))
			}
			op.Output[index].FinishReason = ""
		}
	})
}

// interactionReader reads an interaction, whole or from the events of a stream.
type interactionReader struct {
	finished    func(op *genai.Operation, r *interactionReader)
	interaction object
	usages      []any
	parts       []genai.Part
	steps       []object
	byIndex     map[int64]object
}

func newInteractionReader(finished func(*genai.Operation, *interactionReader)) *interactionReader {
	return &interactionReader{finished: finished, byIndex: map[int64]object{}}
}

func (r *interactionReader) add(event object) (output bool) {
	switch text(event["event_type"]) {
	case "":
		if event["steps"] != nil || event["status"] != nil {
			r.complete(event)
		}
	case "step.start":
		step, _ := event["step"].(object)
		r.put(event, step)
		return text(step["name"]) != ""
	case "step.delta":
		return r.addDelta(event)
	case "interaction.created":
		// A long interaction can go on in another request, which counts its steps anew.
		r.closeSteps()
	case "interaction.completed":
		interaction, _ := event["interaction"].(object)
		r.complete(interaction)
	}
	return false
}

func (r *interactionReader) complete(interaction object) {
	r.interaction = interaction
	if interaction["usage"] != nil {
		r.usages = append(r.usages, interaction["usage"])
	}
	if len(r.steps) == 0 {
		r.parts = append(r.parts, interactionOutput(interaction)...)
	}
	r.closeSteps()
}

func (r *interactionReader) put(event object, step object) object {
	index := integer(event["index"])
	if index == nil || step == nil {
		return object{}
	}
	r.steps = append(r.steps, step)
	r.byIndex[*index] = step
	return step
}

func (r *interactionReader) addDelta(event object) (output bool) {
	var step object
	if index := integer(event["index"]); index != nil {
		step = r.byIndex[*index]
	}
	delta := event["delta"]
	if step == nil {
		// The start is missing when a stream picks up in the middle.
		step = r.put(event, object{})
		if get(delta, "arguments") != nil {
			step["type"] = "function_call"
		}
	}
	if said, ok := get(delta, "text").(string); ok && or(step["type"], "model_output") == "model_output" {
		output = said != ""
		step["type"] = "model_output"
		content := list(step["content"])
		if len(content) > 0 {
			if before, ok := get(content[len(content)-1], "text").(string); ok {
				said, content = before+said, content[:len(content)-1]
			}
		}
		step["content"] = append(content, object{"text": said})
	}
	switch arguments := get(delta, "arguments").(type) {
	case string:
		before, _ := step["arguments"].(string)
		step["arguments"] = before + arguments
		output = output || arguments != ""
	case object:
		step["arguments"] = arguments
		output = true
	}
	if result := get(delta, "result"); result != nil {
		step["result"] = result
		output = true
	}
	return output
}

func (r *interactionReader) closeSteps() {
	steps := make([]any, len(r.steps))
	for index, step := range r.steps {
		steps[index] = step
	}
	r.parts = append(r.parts, interactionOutput(object{"steps": steps})...)
	r.steps, r.byIndex = nil, map[int64]object{}
}

func (r *interactionReader) output() []genai.Message {
	r.closeSteps()
	reason := interactionReasons[text(get(r.interaction, "status"))]
	if r.parts == nil && reason == "" {
		return nil
	}
	return []genai.Message{{Role: "assistant", Parts: r.parts, FinishReason: reason}}
}

func (r *interactionReader) finish(op *genai.Operation) { r.finished(op, r) }
