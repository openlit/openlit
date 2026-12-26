package wire

import (
	"maps"
	"slices"
	"strings"

	"github.com/openlit/openlit/sdk/go/internal/genai"
)

const anthropic = "anthropic"

func anthropicMessage(call *exchange) { call.startMessage(text(call.body["model"])) }

// startMessage records Anthropic's Messages API, which AWS and Google offer too, with the
// model in the address.
func (c *exchange) startMessage(model string) {
	body := c.body
	if list(body["messages"]) == nil {
		return
	}
	c.start(genai.KindInference, anthropic, chatRequest{
		operation: genai.Chat, model: model, settings: body,
		system: ContentParts(body["system"]), input: inputMessages(body["messages"]), tools: tools(body["tools"]),
	})
	c.reader = &messageReader{message: object{}, blocks: map[int64]object{}}
}

// messageReader reads a message, whole or from the events of a stream.
type messageReader struct {
	message object
	blocks  map[int64]object
}

func (r *messageReader) add(event object) (output bool) {
	index := int64(0)
	if given := integer(event["index"]); given != nil {
		index = *given
	}
	switch text(event["type"]) {
	case "message_start":
		r.message, _ = event["message"].(object)
	case "content_block_start":
		block, _ := event["content_block"].(object)
		r.blocks[index] = maps.Clone(block)
		return text(first(block, "text", "thinking", "name")) != ""
	case "content_block_delta":
		if block := r.blocks[index]; block != nil {
			for _, key := range []string{"text", "thinking"} {
				if piece := text(get(event, "delta", key)); piece != "" {
					block[key] = text(block[key]) + piece
					output = true
				}
			}
			if piece := text(get(event, "delta", "partial_json")); piece != "" {
				said, _ := block["input"].(string)
				block["input"] = said + piece
				output = true
			}
		}
	case "message_delta":
		if reason := get(event, "delta", "stop_reason"); reason != nil && r.message != nil {
			r.message["stop_reason"] = reason
		}
		usage, _ := get(r.message, "usage").(object)
		news, _ := event["usage"].(object)
		for key, value := range news {
			if value != nil && usage != nil {
				usage[key] = value
			}
		}
	case "message", "":
		r.message = event
	}
	return output
}

func (r *messageReader) finish(op *genai.Operation) {
	content := list(r.message["content"])
	for _, index := range slices.Sorted(maps.Keys(r.blocks)) {
		content = append(content, r.blocks[index])
	}
	usage := r.message["usage"]
	setResponse(op, r.message)
	op.Set(genai.ResponseServiceTier.String(text(get(usage, "service_tier"))))
	op.Usage = separateUsage(usage, "input_tokens", "output_tokens",
		"cache_read_input_tokens", "cache_creation_input_tokens")
	op.Usage.CacheWriteHour = integer(get(usage, "cache_creation", "ephemeral_1h_input_tokens"))
	op.Output = []genai.Message{{
		Role: "assistant", Parts: ContentParts(content),
		FinishReason: genai.FinishReason(text(r.message["stop_reason"])),
	}}
}

// separateUsage reads counts that leave cached tokens out of the input. The conventions
// want them included.
func separateUsage(usage any, input, output, read, write string) genai.Usage {
	counts := genai.Usage{
		Output: integer(get(usage, output)), CacheRead: integer(get(usage, read)), CacheWrite: integer(get(usage, write)),
	}
	if plain := integer(get(usage, input)); plain != nil {
		counts.Input = sum(plain, counts.CacheRead, counts.CacheWrite)
	}
	return counts
}

// blockParts reads the content of Bedrock's Converse API: objects with one key each,
// which says what they are.
func blockParts(value any) []genai.Part {
	var parts []genai.Part
	for _, block := range list(value) {
		if said, ok := get(block, "text").(string); ok {
			parts = append(parts, genai.Text(said))
		} else if thought := text(get(block, "reasoningContent", "reasoningText", "text")); thought != "" {
			parts = append(parts, genai.Reasoning(thought))
		} else if use := get(block, "toolUse"); use != nil {
			parts = append(parts, genai.ToolCall(text(get(use, "toolUseId")), text(get(use, "name")), get(use, "input")))
		} else if result := get(block, "toolResult"); result != nil {
			var response []any
			for _, item := range list(get(result, "content")) {
				if inner := first(item, "text", "json"); inner != nil {
					item = inner
				}
				response = append(response, item)
			}
			parts = append(parts, genai.ToolResult(text(get(result, "toolUseId")), response))
		} else if part := blockMedia(block); part != nil {
			parts = append(parts, part)
		}
	}
	return parts
}

func blockMedia(block any) genai.Part {
	fields, _ := block.(object)
	for kind, value := range fields {
		if kind == "image" || kind == "video" || kind == "audio" {
			mimeType := text(get(value, "format"))
			if mimeType != "" {
				mimeType = kind + "/" + mimeType
			}
			return genai.Blob(kind, mimeType)
		}
		return genai.Part{"type": "_OTHER", "type_original": kind}
	}
	return nil
}

func bedrockConverse(call *exchange, model string) {
	body := call.body
	settings := object{}
	for from, to := range map[string]string{
		"temperature": "temperature", "topP": "top_p", "maxTokens": "max_tokens", "stopSequences": "stop",
	} {
		settings[to] = get(body, "inferenceConfig", from)
	}
	var input []genai.Message
	for _, message := range list(body["messages"]) {
		input = append(input, genai.Message{Role: text(get(message, "role")), Parts: blockParts(get(message, "content"))})
	}
	var offered []any
	for _, tool := range list(get(body, "toolConfig", "tools")) {
		if spec, ok := get(tool, "toolSpec").(object); ok {
			offered = append(offered, object{
				"name": spec["name"], "description": spec["description"], "parameters": get(spec, "inputSchema", "json"),
			})
		}
	}
	call.start(genai.KindInference, bedrock, chatRequest{
		operation: genai.Chat, model: model, settings: settings,
		system: blockParts(body["system"]), input: input, tools: tools(offered),
	})
	call.reader = &converseReader{blocks: map[int64]object{}}
}

// converseReader reads an answer of the Converse API, whole or from a stream.
type converseReader struct {
	content []any
	blocks  map[int64]object
	reason  string
	usage   any
}

func (r *converseReader) add(event object) (output bool) {
	if message := get(event, "output", "message"); message != nil {
		r.content, r.reason, r.usage = list(get(message, "content")), text(event["stopReason"]), event["usage"]
		return true
	}
	if start := event["contentBlockStart"]; get(start, "start", "toolUse") != nil {
		use, _ := get(start, "start", "toolUse").(object)
		use["input"] = ""
		r.block(start)["toolUse"] = use
		output = true
	}
	if piece := event["contentBlockDelta"]; piece != nil {
		block, delta := r.block(piece), get(piece, "delta")
		if said := text(get(delta, "text")); said != "" {
			block["text"] = text(block["text"]) + said
			output = true
		}
		if use, ok := block["toolUse"].(object); ok {
			arguments := text(get(delta, "toolUse", "input"))
			use["input"] = text(use["input"]) + arguments
			output = output || arguments != ""
		}
		if thought := text(get(delta, "reasoningContent", "text")); thought != "" {
			before := text(get(block, "reasoningContent", "reasoningText", "text"))
			block["reasoningContent"] = object{"reasoningText": object{"text": before + thought}}
			output = true
		}
	}
	if stop := text(get(event, "messageStop", "stopReason")); stop != "" {
		r.reason = stop
	}
	if usage := get(event, "metadata", "usage"); usage != nil {
		r.usage = usage
	}
	return output
}

func (r *converseReader) block(event any) object {
	index := int64(0)
	if given := integer(get(event, "contentBlockIndex")); given != nil {
		index = *given
	}
	if r.blocks[index] == nil {
		r.blocks[index] = object{}
	}
	return r.blocks[index]
}

func (r *converseReader) finish(op *genai.Operation) {
	for _, index := range slices.Sorted(maps.Keys(r.blocks)) {
		r.content = append(r.content, r.blocks[index])
	}
	op.Usage = separateUsage(r.usage, "inputTokens", "outputTokens", "cacheReadInputTokens", "cacheWriteInputTokens")
	for _, written := range list(get(r.usage, "cacheDetails")) {
		if get(written, "ttl") == "1h" {
			op.Usage.CacheWriteHour = integer(get(written, "inputTokens"))
		}
	}
	op.Output = []genai.Message{{
		Role: "assistant", Parts: blockParts(r.content), FinishReason: genai.FinishReason(r.reason),
	}}
}

// bedrockInvoke records a model called with a body of its own. Anthropic's are the most
// used. Of others only the prompt, and the counts that Bedrock adds itself, are read.
func bedrockInvoke(call *exchange, model string) {
	body := call.body
	if strings.Contains(strings.ToLower(model), "embed") {
		call.startEmbeddings(bedrock, embedding{model: model, dimensions: body["dimensions"]},
			func(response object) (string, any) { return "", response["inputTextTokenCount"] })
	} else if strings.Contains(model, "anthropic.") {
		call.startMessage(model)
		if call.reader != nil {
			call.reader = &unwrapped{call.reader}
		}
	} else {
		call.start(genai.KindInference, bedrock, chatRequest{
			operation: genai.Chat, model: model, settings: body, tools: tools(body["tools"]),
			input: inputMessages(first(body, "messages", "prompt", "inputText")),
		})
		call.reader = &unwrapped{newChatReader(nil)}
	}
}

// unwrapped reads the pieces of a model's own stream, which Bedrock sends encoded.
type unwrapped struct{ reader }

func (u *unwrapped) add(event object) bool {
	if encoded := text(get(event, "chunk", "bytes")); encoded != "" {
		event = decodeBase64(encoded)
	}
	return u.reader.add(event)
}
