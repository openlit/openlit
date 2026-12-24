package wire

import (
	"strings"

	semconv "go.opentelemetry.io/otel/semconv/v1.41.0"

	"github.com/openlit/openlit/sdk/go/internal/genai"
)

const elevenlabs = "elevenlabs"

// elevenLabsRoute recognises speech, dialogue, sound effects, voice changing and
// transcription.
func elevenLabsRoute(path string) starter {
	path = strings.TrimPrefix(path, "/v1/")
	resource, _, _ := strings.Cut(path, "/")
	switch resource {
	case "text-to-speech", "sound-generation":
		return func(call *exchange) { elevenLabsSpeech(call, text(call.body["text"])) }
	case "speech-to-speech":
		return func(call *exchange) { elevenLabsSpeech(call, "") }
	case "text-to-dialogue":
		return func(call *exchange) {
			var lines []string
			for _, line := range list(call.body["inputs"]) {
				lines = append(lines, text(get(line, "text")))
			}
			elevenLabsSpeech(call, strings.Join(lines, "\n"))
		}
	case "speech-to-text":
		if path != resource {
			return nil
		}
		return elevenLabsTranscript
	}
	return nil
}

func elevenLabsSpeech(call *exchange, said string) {
	call.startSpeech(elevenlabs, text(call.body["model_id"]), said)
}

func elevenLabsTranscript(call *exchange) {
	model := text(call.body["model_id"])
	call.startMedia(elevenlabs, media{"text", model, ""}, read(func(op *genai.Operation, response object) {
		op.Set(semconv.GenAIResponseID(text(response["transcription_id"])))
		say(op, text(response["text"]))
		transcriptCost(op, number(response["audio_duration_secs"]), model)
	}))
}

// Only these arguments are recorded: others can hold headers and credentials.
var firecrawlArguments = []string{"url", "urls", "query", "prompt", "search", "limit", "schema", "formats"}

// firecrawlLarge are the sources of pages, and images of them.
var firecrawlLarge = map[string]bool{"html": true, "rawHtml": true, "screenshot": true, "audio": true, "video": true}

var firecrawlTools = map[string]string{
	"scrape": "scrape", "search": "search", "map": "map", "crawl": "start_crawl", "batch/scrape": "start_batch_scrape",
	"extract": "start_extract", "agent": "start_agent", "parse": "parse", "deep-research": "start_deep_research",
}

// firecrawlRoute recognises tools, named as they are in Firecrawl's MCP server.
func firecrawlRoute(path string) starter {
	_, path, _ = strings.Cut(strings.TrimPrefix(path, "/"), "/")
	name := firecrawlTools[path]
	if name == "" {
		return nil
	}
	return func(call *exchange) {
		if !call.from("firecrawl") {
			return
		}
		arguments := object{}
		for _, key := range firecrawlArguments {
			if value := call.body[key]; value != nil {
				arguments[key] = value
			}
		}
		name := "firecrawl_" + name
		call.op = genai.Start(call.Context(), genai.KindTool, genai.ExecuteTool, name,
			semconv.GenAIToolName(name), semconv.GenAIToolType("extension"),
			semconv.GenAIToolCallArgumentsKey.String(genai.Encode(arguments)),
		)
		call.reader = read(func(op *genai.Operation, response object) {
			op.SetToolResult(readable(response))
		})
	}
}

func readable(value any) any {
	switch value := value.(type) {
	case []any:
		result := make([]any, len(value))
		for index, item := range value {
			result[index] = readable(item)
		}
		return result
	case object:
		result := object{}
		for key, item := range value {
			if !firecrawlLarge[key] && item != nil {
				result[key] = readable(item)
			}
		}
		return result
	}
	return value
}
