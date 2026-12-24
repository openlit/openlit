package wire

import (
	"net/http"
	"net/url"
	"strings"
)

// starter begins recording a request, by setting op, and reader if there is something to
// read in the response. It leaves op nil for a request that is not worth recording.
type starter func(call *exchange)

// suffixes are the ends of paths by which most APIs are known. What comes before them
// differs between providers and gateways.
var suffixes = []struct {
	end   string
	start starter
}{
	// Before OpenAI's, whose paths end the same way.
	{"/api/chat", ollamaChat},
	{"/api/generate", ollamaGenerate},
	{"/api/embed", ollamaEmbed},
	{"/api/embeddings", ollamaEmbed},
	{"/v2/chat", cohereChat},
	{"/v1/chat", cohereChatV1},
	{"/v2/embed", cohereEmbed},
	{"/v1/embed", cohereEmbed},
	{"/actions/chat", ociChat},
	{"/actions/embedText", ociEmbed},

	{"/chat/completions", openaiChat},
	{"/agents/completions", agentCompletions},
	{"/completions", openaiCompletion},
	{"/embeddings", openaiEmbeddings},
	{"/responses", openaiResponse},
	{"/images/generations", openaiImage},
	{"/images/edits", openaiImage},
	{"/images/variations", openaiImage},
	{"/audio/speech", openaiSpeech},
	{"/audio/transcriptions", openaiTranscript},
	{"/audio/translations", openaiTranscript},
	{"/moderations", openaiModeration},
	{"/videos", openaiVideo},
	{"/messages", anthropicMessage},
	{"/interactions", googleInteraction},
}

// route finds what records a request. It runs on every request an app makes, so it only
// looks at the address.
func route(request *http.Request) starter {
	path := strings.TrimSuffix(request.URL.Path, "/")
	host := request.URL.Hostname()
	if start := databaseRoute(request, path); start != nil {
		return start
	}
	parent, last := cut(path)
	if request.Method == http.MethodGet {
		switch {
		case last == "" || strings.HasSuffix(last, ":"):
		case strings.HasSuffix(parent, "/responses") && (strings.HasPrefix(last, "resp_") || providerOf(request) != ""):
			return func(call *exchange) { fetchResponse(call, last) }
		case strings.HasSuffix(parent, "/interactions") && providerOf(request) != "":
			return func(call *exchange) { fetchInteraction(call, last) }
		}
		return nil
	}
	if request.Method != http.MethodPost {
		return nil
	}
	if model, action, ok := strings.Cut(last, ":"); ok {
		if start := googleRoute(model, action); start != nil {
			return start
		}
	}
	if start := bedrockRoute(request.URL); start != nil {
		return start
	}
	switch {
	case strings.HasPrefix(host, "api.") && strings.Contains(host, "elevenlabs.io"):
		return elevenLabsRoute(path)
	case strings.HasSuffix(host, "firecrawl.dev"):
		return firecrawlRoute(path)
	case last == "search" && strings.Contains(path, "/vector_stores/"):
		return openaiSearch
	case last == "messages" && strings.Contains(path, "/threads/"):
		return nil
	}
	for _, api := range suffixes {
		if strings.HasSuffix(path, api.end) {
			return api.start
		}
	}
	return nil
}

func cut(path string) (parent, last string) {
	index := strings.LastIndexByte(path, '/')
	if index < 0 {
		return "", path
	}
	return path[:index], path[index+1:]
}

// providers are the names of who answers at an address, by the end of its host. Those
// that the conventions list are spelled as there.
var providers = []struct{ host, name string }{
	{"openai.azure.com", "azure.ai.openai"},
	{"cognitiveservices.azure.com", "azure.ai.openai"},
	{"services.ai.azure.com", "azure.ai.inference"},
	{"models.ai.azure.com", "azure.ai.inference"},
	{"anthropic.com", "anthropic"},
	{"generativelanguage.googleapis.com", "gcp.gemini"},
	{"aiplatform.googleapis.com", "gcp.vertex_ai"},
	{"amazonaws.com", "aws.bedrock"},
	{"api.aws", "aws.bedrock"},
	{"groq.com", "groq"},
	{"mistral.ai", "mistral"},
	{"deepseek.com", "deepseek"},
	{"x.ai", "x_ai"},
	{"perplexity.ai", "perplexity"},
	{"cohere.com", "cohere"},
	{"cohere.ai", "cohere"},
	{"together.xyz", "together"},
	{"together.ai", "together"},
	{"ai21.com", "ai21"},
	{"huggingface.co", "huggingface"},
	{"portkey.ai", "portkey"},
	{"sarvam.ai", "sarvam"},
	{"premai.io", "premai"},
	{"assemblyai.com", "assemblyai"},
	{"elevenlabs.io", "elevenlabs"},
	{"oraclecloud.com", "oracle_cloud.generative_ai"},
	{"inference.do-ai.run", "gradient"},
}

// providerOf names who answers, or gives nothing when the address does not say. Then the
// API that is spoken decides.
func providerOf(request *http.Request) string {
	host := request.URL.Hostname()
	for _, provider := range providers {
		if rest, ok := strings.CutSuffix(host, provider.host); ok &&
			(rest == "" || strings.HasSuffix(rest, ".") || strings.HasSuffix(rest, "-")) {
			return provider.name
		}
	}
	return ""
}

// unescaped gives the last piece of a path as it was before it became part of one.
func unescaped(piece string) string {
	if plain, err := url.PathUnescape(piece); err == nil {
		return plain
	}
	return piece
}
