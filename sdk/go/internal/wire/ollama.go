package wire

import (
	"maps"

	"github.com/openlit/openlit/sdk/go/internal/genai"
)

const ollama = "ollama"

func ollamaChat(call *exchange) { startOllama(call, genai.Chat) }

func ollamaGenerate(call *exchange) { startOllama(call, genai.TextCompletion) }

func startOllama(call *exchange, operation string) {
	// Ollama streams unless told otherwise, one JSON object a line.
	call.stream = call.body["stream"] == nil || flag(call.body["stream"])
	body := maps.Clone(call.body)
	options, _ := body["options"].(object)
	maps.Copy(body, options)
	// A negative num_predict means no limit.
	if limit := integer(options["num_predict"]); limit != nil && *limit > 0 {
		body["max_tokens"] = options["num_predict"]
	}
	call.startChat(genai.KindInference, ollama, operation, body)
	call.reader = newChatReader(ollamaAnswer)
}

// ollamaAnswer gives a response, or a piece of one, OpenAI's shape.
func ollamaAnswer(event object) object {
	answer := object{"model": event["model"]}
	if flag(event["done"]) {
		answer["usage"] = object{
			"prompt_tokens": event["prompt_eval_count"], "completion_tokens": event["eval_count"],
			"cache_read_input_tokens": event["prompt_eval_cached_count"],
		}
	}
	finish := event["done_reason"]
	if finish == nil && flag(event["done"]) {
		finish = "stop"
	}
	message, _ := event["message"].(object)
	if message == nil {
		message = object{"content": event["response"], "thinking": event["thinking"]}
	}
	answer["choices"] = []any{object{"finish_reason": finish, "message": object{
		"role": message["role"], "content": message["content"],
		"reasoning": message["thinking"], "tool_calls": message["tool_calls"],
	}}}
	return answer
}

func ollamaEmbed(call *exchange) {
	call.startEmbeddings(ollama, embedding{model: text(call.body["model"]), dimensions: call.body["dimensions"]},
		func(response object) (string, any) { return text(response["model"]), response["prompt_eval_count"] })
}
