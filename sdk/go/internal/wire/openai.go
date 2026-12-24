package wire

import (
	"maps"
	"net/http"
	"slices"
	"strings"
	"unicode/utf16"

	"go.opentelemetry.io/otel/attribute"
	semconv "go.opentelemetry.io/otel/semconv/v1.41.0"

	"github.com/openlit/openlit/sdk/go/internal/genai"
)

const openai = "openai"

// startChat begins a request in OpenAI's shape. Requests without a model or messages are
// for something else that has a path like it.
func (c *exchange) startChat(kind genai.Kind, fallback, operation string, body object, extra ...attribute.KeyValue) {
	input := first(body, "messages", "prompt")
	if input == nil {
		return
	}
	model := text(body["model"])
	if model == "" {
		model = azureDeployment(c.URL.Path)
	}
	c.start(kind, fallback, chatRequest{
		operation: operation, model: model, settings: body, input: inputMessages(input),
		tools: tools(body["tools"]), extra: append(extra, outputType(body["response_format"])),
	})
}

// azureDeployment finds the model Azure has in the path: /openai/deployments/<name>/...
func azureDeployment(path string) string {
	_, rest, _ := strings.Cut(path, "/deployments/")
	name, _, _ := strings.Cut(rest, "/")
	return name
}

func openaiChat(call *exchange) {
	call.startChat(genai.KindInference, openai, genai.Chat, call.body)
	if call.op != nil && strings.HasSuffix(call.provider, openai) {
		call.op.Set(semconv.OpenAIAPITypeChatCompletions)
	}
	call.reader = newChatReader(nil)
}

func openaiCompletion(call *exchange) {
	call.startChat(genai.KindInference, openai, genai.TextCompletion, call.body)
	call.reader = newChatReader(nil)
}

// agentCompletions records an agent that Mistral hosts, called like a model.
func agentCompletions(call *exchange) {
	id := text(call.body["agent_id"])
	call.startChat(genai.KindRemoteAgent, "mistral", genai.InvokeAgent, call.body, semconv.GenAIAgentID(id))
	call.reader = remoteAgent{newChatReader(nil)}
}

// remoteAgent leaves out what the conventions have no place for on an agent.
type remoteAgent struct{ *chatReader }

func (r remoteAgent) finish(op *genai.Operation) {
	op.Usage = openaiUsage(r.response["usage"])
	op.Output = r.answers.messages()
}

// embedding is a request for embeddings, whoever it is for.
type embedding struct {
	model      string
	dimensions any
	formats    []string
}

// vectors are where responses have their embeddings, which are large.
var vectors = []string{"data", "embedding", "embeddings"}

func (c *exchange) startEmbeddings(fallback string, request embedding, convert func(object) (model string, tokens any)) {
	if request.model == "" {
		return
	}
	c.start(genai.KindEmbeddings, fallback, chatRequest{
		operation: genai.Embeddings, model: request.model,
		extra: []attribute.KeyValue{
			intOf(semconv.GenAIEmbeddingsDimensionCountKey, request.dimensions),
			semconv.GenAIRequestEncodingFormats(request.formats...),
		},
	})
	c.reader = &embeddingReader{convert: convert}
	c.without = vectors
}

type embeddingReader struct {
	convert func(object) (model string, tokens any)
	model   string
	tokens  *int64
}

func (r *embeddingReader) add(response object) bool {
	model, tokens := r.convert(response)
	r.model, r.tokens = model, integer(tokens)
	return true
}

func (r *embeddingReader) finish(op *genai.Operation) {
	op.Set(semconv.GenAIResponseModelKey.String(r.model))
	op.Usage.Input = r.tokens
}

func openaiEmbeddings(call *exchange) {
	model := text(call.body["model"])
	if model == "" {
		model = azureDeployment(call.URL.Path)
	}
	call.startEmbeddings(openai, embedding{
		model: model, dimensions: call.body["dimensions"], formats: strs(call.body["encoding_format"]),
	}, func(response object) (string, any) {
		return text(response["model"]), first(response["usage"], "prompt_tokens", "total_tokens")
	})
}

// media is a request for something other than text, or made of it. The conventions have
// these as generate_content with an output type.
type media struct{ kind, model, prompt string }

func (c *exchange) startMedia(fallback string, request media, read reader) {
	c.start(genai.KindInference, fallback, chatRequest{
		operation: genai.GenerateContent, model: request.model, input: genai.User(request.prompt),
		extra: []attribute.KeyValue{semconv.GenAIOutputTypeKey.String(request.kind)},
	})
	c.reader = read
}

// readerFunc reads a response in one go.
type readerFunc struct {
	read func(op *genai.Operation, response object)
	last object
}

func (r *readerFunc) add(event object) bool {
	r.last = event
	return text(first(event, "delta", "b64_json", "audio")) != ""
}

func (r *readerFunc) finish(op *genai.Operation) { r.read(op, r.last) }

func read(function func(op *genai.Operation, response object)) reader {
	return &readerFunc{read: function}
}

// mediaUsage reads tokens given as input_tokens and output_tokens.
func mediaUsage(op *genai.Operation, response object) {
	op.Usage.Input = integer(get(response, "usage", "input_tokens"))
	op.Usage.Output = integer(get(response, "usage", "output_tokens"))
}

func say(op *genai.Operation, said string) {
	if said != "" {
		op.Output = []genai.Message{{Role: "assistant", Parts: []genai.Part{genai.Text(said)}}}
	}
}

func or(value any, otherwise string) string {
	if given := text(value); given != "" {
		return given
	}
	return otherwise
}

func openaiImage(call *exchange) {
	body := call.body
	model := text(body["model"])
	call.without = vectors
	call.startMedia(openai, media{"image", model, text(body["prompt"])}, read(mediaUsage))
	if call.op == nil {
		return
	}
	count := 1.0
	if given := number(body["n"]); given != nil {
		count = *given
	}
	call.op.SetCost(call.op.Pricing().Image(model, or(body["size"], "1024x1024"), or(body["quality"], "standard"), count))
}

// startSpeech records text turned to speech, which is priced by character.
func (c *exchange) startSpeech(fallback, model, said string) {
	c.binary = true
	c.startMedia(fallback, media{"speech", model, said}, nil)
	if c.op != nil && said != "" {
		// Counted as JavaScript does, which is what the shared cases have.
		c.op.SetCost(c.op.Pricing().Speech(len(utf16.Encode([]rune(said))), model))
	}
}

func openaiSpeech(call *exchange) {
	call.startSpeech(openai, text(call.body["model"]), text(call.body["input"]))
}

func openaiTranscript(call *exchange) {
	model := text(call.body["model"])
	call.startMedia(openai, media{"text", model, text(call.body["prompt"])},
		read(func(op *genai.Operation, response object) {
			say(op, text(response["text"]))
			mediaUsage(op, response)
			seconds := number(get(response, "usage", "seconds"))
			if seconds == nil {
				seconds = number(response["duration"])
			}
			transcriptCost(op, seconds, model)
		}))
}

func transcriptCost(op *genai.Operation, seconds *float64, model string) {
	if seconds != nil {
		op.SetCost(op.Pricing().Transcript(*seconds, model))
	}
}

func openaiModeration(call *exchange) {
	call.start(genai.KindInference, openai, chatRequest{
		operation: genai.Moderation, model: text(call.body["model"]),
		input: []genai.Message{{Role: "user", Parts: ContentParts(call.body["input"])}},
	})
	call.reader = read(func(op *genai.Operation, response object) {
		setResponse(op, response)
		said := "not flagged"
		for _, result := range list(response["results"]) {
			if flag(get(result, "flagged")) {
				said = "flagged"
			}
		}
		say(op, said)
	})
}

func openaiVideo(call *exchange) {
	call.startMedia(openai, media{"video", text(call.body["model"]), text(call.body["prompt"])},
		read(func(op *genai.Operation, response object) {
			setResponse(op, response)
			if seconds := number(response["seconds"]); seconds != nil {
				op.SetCost(op.Pricing().Video(*seconds, text(response["model"])))
			}
		}))
}

func openaiSearch(call *exchange) {
	parent, _ := cut(strings.TrimSuffix(call.URL.Path, "/"))
	_, store := cut(parent)
	if !call.from(openai) {
		return
	}
	call.op = genai.Start(call.Context(), genai.KindSearch, genai.Retrieval, store, append(server(call.URL),
		semconv.GenAIProviderNameKey.String(call.provider),
		semconv.GenAIDataSourceID(store),
		semconv.GenAIRetrievalQueryText(strings.Join(strs(call.body["query"]), "\n")),
		intOf(genai.RetrievalTopK, call.body["max_num_results"]),
	)...)
	call.reader = read(func(op *genai.Operation, response object) {
		var documents []object
		for _, item := range list(response["data"]) {
			documents = append(documents, object{"id": get(item, "file_id"), "score": get(item, "score")})
		}
		if documents != nil {
			op.Set(semconv.GenAIRetrievalDocumentsKey.String(genai.Encode(documents)))
		}
	})
}

// openaiResponse records the Responses API.
func openaiResponse(call *exchange) {
	body := call.body
	settings := object{
		"temperature": body["temperature"], "top_p": body["top_p"],
		"max_tokens": body["max_output_tokens"], "service_tier": body["service_tier"],
		"reasoning_effort": get(body, "reasoning", "effort"),
	}
	conversation := text(body["conversation"])
	if conversation == "" {
		conversation = text(get(body, "conversation", "id"))
	}
	call.start(genai.KindInference, openai, chatRequest{
		operation: genai.Chat, model: text(body["model"]), settings: settings,
		system: ContentParts(body["instructions"]), input: responseInput(body["input"]),
		tools: responseTools(body["tools"]),
		extra: []attribute.KeyValue{
			semconv.OpenAIAPITypeResponses,
			genai.RequestPreviousID.String(text(body["previous_response_id"])),
			semconv.GenAIConversationID(conversation),
			outputType(get(body, "text", "format")),
		},
	})
	call.reader = &responseReader{finished: func(op *genai.Operation, response object) {
		setResponse(op, response)
		usage := response["usage"]
		op.Usage = genai.Usage{
			Input: integer(get(usage, "input_tokens")), Output: integer(get(usage, "output_tokens")),
			CacheRead: integer(get(usage, "input_tokens_details", "cached_tokens")),
			Reasoning: integer(get(usage, "output_tokens_details", "reasoning_tokens")),
		}
		op.Output = responseOutput(response)
		if failed := response["error"]; failed != nil {
			op.Fail(or(get(failed, "code"), "_OTHER"), text(get(failed, "message")))
		}
	}}
}

// responseTools also has the tools OpenAI runs, which have a type and no name.
func responseTools(value any) []genai.Tool {
	var found []genai.Tool
	for _, item := range list(value) {
		if own := tools([]any{item}); own != nil {
			found = append(found, own...)
		} else if kind := text(get(item, "type")); kind != "" {
			found = append(found, genai.Tool{Type: kind, Name: kind})
		}
	}
	return found
}

// responseReader finds the response, which each event that ends a stream has whole.
type responseReader struct {
	finished func(op *genai.Operation, response object)
	last     object
	// items are what was said so far, for a stream that never gets to its end.
	items map[int64]object
}

func (r *responseReader) add(event object) bool {
	r.collect(event)
	if response, ok := event["response"].(object); ok {
		event = response
	} else if text(event["type"]) != "" {
		// The name of a tool comes with its item, everything else in a delta.
		return text(first(event, "delta", "partial_image_b64")) != "" ||
			event["type"] == "response.output_item.added" && text(get(event, "item", "name")) != ""
	}
	r.last = event
	return false
}

func (r *responseReader) finish(op *genai.Operation) {
	if len(r.items) > 0 && len(list(r.last["output"])) == 0 {
		if r.last = maps.Clone(r.last); r.last == nil {
			r.last = object{}
		}
		var output []any
		for _, index := range slices.Sorted(maps.Keys(r.items)) {
			output = append(output, r.items[index])
		}
		r.last["output"] = output
	}
	r.finished(op, r.last)
}

func (r *responseReader) collect(event object) {
	index := integer(event["output_index"])
	if index == nil {
		return
	}
	if r.items == nil {
		r.items = map[int64]object{}
	}
	kind, delta := text(event["type"]), text(event["delta"])
	if item, ok := event["item"].(object); ok {
		r.items[*index] = maps.Clone(item)
		return
	}
	item := r.items[*index]
	if item == nil {
		item = object{}
		r.items[*index] = item
	}
	// said adds to the only part an item gets here. Its end brings all of them.
	said := func(field, kind string) {
		before := ""
		if parts := list(item[field]); len(parts) > 0 {
			before = text(get(parts[0], "text"))
		}
		item[field] = []any{object{"type": kind, "text": before + delta}}
	}
	switch kind {
	case "response.output_text.delta":
		said("content", "output_text")
	case "response.reasoning_summary_text.delta":
		said("summary", "summary_text")
	case "response.reasoning_text.delta":
		said("content", "reasoning_text")
	case "response.function_call_arguments.delta":
		item["arguments"] = text(item["arguments"]) + delta
	case "response.custom_tool_call_input.delta":
		item["input"] = text(item["input"]) + delta
	}
}

// serverTools are what OpenAI runs itself, by the type of their items.
var serverTools = map[string]string{
	"code_interpreter_call": "code_interpreter", "file_search_call": "file_search",
	"image_generation_call": "image_generation", "mcp_call": "mcp", "mcp_list_tools": "mcp_list_tools",
	"tool_search_call": "tool_search", "web_search_call": "web_search",
}

// responseItem reads one thing said, of those the Responses API keeps in a list.
func responseItem(item any) []genai.Part {
	kind, id := text(get(item, "type")), text(get(item, "call_id"))
	switch kind {
	case "function_call":
		return []genai.Part{genai.ToolCall(id, text(get(item, "name")), get(item, "arguments"))}
	case "custom_tool_call":
		part := genai.ToolCall(id, text(get(item, "name")), nil)
		part["arguments"] = get(item, "input")
		return []genai.Part{part}
	case "computer_call":
		return []genai.Part{genai.ToolCall(id, "computer", object{"action": get(item, "action")})}
	case "function_call_output", "custom_tool_call_output", "computer_call_output":
		return []genai.Part{genai.ToolResult(id, get(item, "output"))}
	case "reasoning":
		var parts []genai.Part
		for _, thought := range slices.Concat(list(get(item, "summary")), list(get(item, "content"))) {
			parts = append(parts, genai.Reasoning(text(get(thought, "text"))))
		}
		return parts
	}
	if tool := serverTools[kind]; tool != "" {
		return []genai.Part{serverTool(tool, or(get(item, "name"), tool), text(get(item, "id")), item)}
	}
	return ContentParts(get(item, "content"))
}

// serverTool makes the part for a tool that the provider ran.
func serverTool(kind, name, id string, item any) genai.Part {
	part := genai.Part{"type": "server_tool_call", "name": name, "server_tool_call": serverToolPayload(kind, item)}
	if id != "" {
		part["id"] = id
	}
	return part
}

func serverToolPayload(kind string, item any) object {
	payload := object{"type": kind}
	fields, _ := item.(object)
	for key, value := range fields {
		// An image that was made comes as the result, encoded.
		isImage := kind == "image_generation" && key == "result"
		if key != "id" && key != "call_id" && key != "type" && key != "name" && value != nil && !isImage {
			payload[key] = value
		}
	}
	return payload
}

func responseInput(input any) []genai.Message {
	if said := text(input); said != "" {
		return genai.User(said)
	}
	var messages []genai.Message
	for _, item := range list(input) {
		role := text(get(item, "role"))
		if role == "" {
			role = "assistant"
			if strings.HasSuffix(text(get(item, "type")), "_output") {
				role = "tool"
			}
		}
		if parts := responseItem(item); role != "" && len(parts) > 0 {
			messages = append(messages, genai.Message{Role: role, Parts: parts})
		}
	}
	return messages
}

func responseOutput(response object) []genai.Message {
	message := genai.Message{Role: "assistant"}
	calls := false
	for _, item := range list(response["output"]) {
		parts := responseItem(item)
		for _, part := range parts {
			calls = calls || part["type"] == "tool_call"
		}
		message.Parts = append(message.Parts, parts...)
	}
	switch status := text(response["status"]); {
	case status == "failed":
		message.FinishReason = "error"
	case status == "cancelled":
		message.FinishReason = "interrupted"
	case status == "incomplete":
		message.FinishReason = or(get(response, "incomplete_details", "reason"), status)
		if message.FinishReason == "max_output_tokens" {
			message.FinishReason = "length"
		}
	case calls && status != "in_progress":
		message.FinishReason = "tool_call"
	case status == "completed":
		message.FinishReason = "stop"
	}
	if message.Parts == nil && message.FinishReason == "" {
		return nil
	}
	return []genai.Message{message}
}

// startFetch records asking for a response the provider kept. No model runs, so there is
// no usage: the call that made the response has it.
func (c *exchange) startFetch(fallback, id string, cursor string, extra ...attribute.KeyValue) {
	if !c.from(fallback) {
		return
	}
	c.stream = c.URL.Query().Get("stream") == "true"
	attributes := append(server(c.URL),
		semconv.GenAIProviderNameKey.String(c.provider),
		semconv.GenAIResponseID(id),
	)
	if c.stream {
		attributes = append(attributes, semconv.GenAIRequestStream(true), genai.RequestStreamCursor.String(cursor))
	}
	c.op = genai.Start(c.Context(), genai.KindFetch, genai.FetchResponse, "", append(attributes, extra...)...)
}

func fetchResponse(call *exchange, id string) {
	call.startFetch(openai, id, call.URL.Query().Get("starting_after"), semconv.OpenAIAPITypeResponses)
	call.reader = &responseReader{finished: func(op *genai.Operation, response object) {
		setResponse(op, response)
		op.Set(genai.ResponseStatus.String(text(response["status"])))
		op.System = ContentParts(response["instructions"])
		op.Tools = responseTools(response["tools"])
		op.Output = responseOutput(response)
	}}
}

var _ http.RoundTripper = (*Transport)(nil)
