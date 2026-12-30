package wire

import (
	"maps"
	"strings"

	"github.com/openlit/openlit/sdk/go/internal/genai"
)

const oracle = "oracle_cloud.generative_ai"

func ociModel(body any) string {
	return text(first(get(body, "servingMode"), "modelId", "endpointId"))
}

// ociMessage gives a message of any of OCI's three chat formats OpenAI's shape.
func ociMessage(given any) object {
	role := strings.ToLower(or(get(given, "role"), "assistant"))
	content := first(given, "content", "message")
	switch role {
	case "chatbot":
		role = "assistant"
	case "tool":
		if parts := list(content); parts != nil {
			var said strings.Builder
			for _, part := range parts {
				said.WriteString(text(get(part, "text")))
			}
			content = said.String()
		}
	}
	var calls []any
	for _, call := range list(get(given, "toolCalls")) {
		function := call
		if nested := get(call, "function"); nested != nil {
			function = nested
		}
		calls = append(calls, object{"id": get(call, "id"), "function": object{
			"name": get(function, "name"), "arguments": first(function, "arguments", "parameters"),
		}})
	}
	return object{
		"role": role, "content": content, "reasoning_content": get(given, "reasoningContent"),
		"tool_call_id": get(given, "toolCallId"), "tool_calls": calls,
	}
}

func ociChat(call *exchange) {
	chat, _ := call.body["chatRequest"].(object)
	messages := list(chat["messages"])
	if messages == nil {
		// Cohere's first format sends the new message apart from the old ones.
		messages = append(messages, object{"role": "SYSTEM", "content": chat["preambleOverride"]})
		messages = append(messages, list(chat["chatHistory"])...)
		messages = append(messages, object{"role": "USER", "content": chat["message"]})
	}
	var input []any
	for _, message := range messages {
		converted := ociMessage(message)
		if text(converted["content"]) != "" || list(converted["content"]) != nil || list(converted["tool_calls"]) != nil {
			input = append(input, converted)
		}
	}
	body := object{
		"model": ociModel(call.body), "messages": input, "tools": chat["tools"], "n": chat["numGenerations"],
		"temperature": chat["temperature"], "top_p": chat["topP"], "top_k": chat["topK"], "seed": chat["seed"],
		"max_tokens": firstOf(chat["maxTokens"], chat["maxCompletionTokens"]), "stop": firstOf(chat["stop"], chat["stopSequences"]),
		"frequency_penalty": chat["frequencyPenalty"], "presence_penalty": chat["presencePenalty"],
		"reasoning_effort": strings.ToLower(text(chat["reasoningEffort"])),
		"response_format":  object{"type": strings.ToLower(text(get(chat, "responseFormat", "type")))},
	}
	call.stream = flag(chat["isStream"])
	call.startChat(genai.KindInference, oracle, genai.Chat, body)
	call.reader = newChatReader(func(event object) object {
		answer, isChunk := event, true
		if whole, ok := event["chatResponse"].(object); ok {
			answer, isChunk = whole, false
		}
		converted := object{"id": answer["id"], "model": event["modelId"]}
		if usage := answer["usage"]; usage != nil {
			converted["usage"] = object{
				"prompt_tokens": get(usage, "promptTokens"), "completion_tokens": get(usage, "completionTokens"),
				"prompt_tokens_details":     object{"cached_tokens": get(usage, "promptTokensDetails", "cachedTokens")},
				"completion_tokens_details": object{"reasoning_tokens": get(usage, "completionTokensDetails", "reasoningTokens")},
			}
		}
		choices := list(answer["choices"])
		if choices == nil {
			choice := maps.Clone(answer)
			if choice["message"] == nil {
				choice["message"] = object{"content": answer["text"], "toolCalls": answer["toolCalls"]}
			}
			choices = []any{choice}
		}
		var found []any
		for _, choice := range choices {
			message := ociMessage(get(choice, "message"))
			if isChunk && text(get(choice, "finishReason")) != "" && answer["apiFormat"] == "COHERE" {
				// Cohere's last event repeats the whole text.
				message["content"] = nil
			}
			found = append(found, object{
				"index": get(choice, "index"), "finish_reason": get(choice, "finishReason"), "message": message,
			})
		}
		converted["choices"] = found
		return converted
	})
}

func ociEmbed(call *exchange) {
	call.startEmbeddings(oracle, embedding{
		model: ociModel(call.body), dimensions: call.body["outputDimensions"], formats: strs(call.body["embeddingTypes"]),
	}, func(response object) (string, any) {
		return text(response["modelId"]), get(response, "usage", "promptTokens")
	})
}
