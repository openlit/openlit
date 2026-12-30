package wire

import (
	"maps"

	"github.com/openlit/openlit/sdk/go/internal/genai"
)

const cohere = "cohere"

func cohereChat(call *exchange) {
	call.startChat(genai.KindInference, cohere, genai.Chat, call.body)
	call.reader = newChatReader(func(event object) object {
		kind := text(event["type"])
		if kind == "" {
			return cohereAnswer(event["id"], event["usage"], event["finish_reason"], event["message"])
		}
		delta := event["delta"]
		message, _ := get(delta, "message").(object)
		message = maps.Clone(message)
		if content, ok := message["content"].(object); ok {
			message["content"] = []any{content}
		}
		if tool, ok := message["tool_calls"].(object); ok {
			tool = maps.Clone(tool)
			tool["index"] = event["index"]
			message["tool_calls"] = []any{tool}
		}
		var id any
		if kind == "message-start" {
			id = event["id"]
		}
		return cohereAnswer(id, get(delta, "usage"), get(delta, "finish_reason"), message)
	})
}

// cohereAnswer gives a response, or a piece of one, OpenAI's shape.
func cohereAnswer(id, usage, finish, message any) object {
	answer := object{"id": id}
	if usage != nil {
		// Billed units come first, as the conventions ask.
		count := func(name string) any {
			return firstOf(get(usage, "billed_units", name), get(usage, "tokens", name))
		}
		answer["usage"] = object{
			"prompt_tokens": count("input_tokens"), "completion_tokens": count("output_tokens"),
			"prompt_tokens_details": object{"cached_tokens": get(usage, "cached_tokens")},
		}
	}
	answer["choices"] = []any{object{"finish_reason": finish, "message": object{
		"content": get(message, "content"), "reasoning": get(message, "tool_plan"), "tool_calls": get(message, "tool_calls"),
	}}}
	return answer
}

func firstOf(values ...any) any {
	for _, value := range values {
		if value != nil {
			return value
		}
	}
	return nil
}

var cohereRoles = map[string]string{"CHATBOT": "assistant", "SYSTEM": "system", "TOOL": "tool"}

// cohereChatV1 records the first version of the API, which takes the last message apart
// from those before it.
func cohereChatV1(call *exchange) {
	if text(call.body["message"]) == "" {
		return
	}
	var messages []any
	for _, item := range list(call.body["chat_history"]) {
		role := cohereRoles[text(get(item, "role"))]
		if role == "" {
			role = "user"
		}
		messages = append(messages, object{"role": role, "content": get(item, "message")})
	}
	body := maps.Clone(call.body)
	body["messages"] = append(messages, object{"role": "user", "content": body["message"]})
	call.startChat(genai.KindInference, cohere, genai.Chat, body)
	if call.op == nil {
		return
	}
	call.op.System = ContentParts(body["preamble"])
	call.reader = newChatReader(func(event object) object {
		var said any
		switch text(event["event_type"]) {
		case "":
			said = event["text"]
		case "text-generation":
			return object{"choices": []any{object{"message": object{"content": event["text"]}}}}
		case "stream-end":
			event, _ = event["response"].(object)
		default:
			return object{}
		}
		var calls []any
		for _, tool := range list(event["tool_calls"]) {
			calls = append(calls, object{"function": object{"name": get(tool, "name"), "arguments": get(tool, "parameters")}})
		}
		return cohereAnswer(event["generation_id"], event["meta"], event["finish_reason"],
			object{"content": said, "tool_calls": calls})
	})
}

func cohereEmbed(call *exchange) {
	call.startEmbeddings(cohere, embedding{
		model: text(call.body["model"]), dimensions: call.body["output_dimension"],
		formats: strs(call.body["embedding_types"]),
	}, func(response object) (string, any) {
		return "", first(get(response, "meta", "billed_units"), "input_tokens", "image_tokens")
	})
}
