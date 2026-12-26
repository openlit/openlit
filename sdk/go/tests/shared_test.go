package tests

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"strings"
	"testing"

	"github.com/anthropics/anthropic-sdk-go"
	anthropicoption "github.com/anthropics/anthropic-sdk-go/option"
	ollama "github.com/ollama/ollama/api"
	"github.com/openai/openai-go/v3"
	"github.com/openai/openai-go/v3/option"
	"github.com/openai/openai-go/v3/responses"
	"google.golang.org/genai"
	"google.golang.org/genai/interactions/models/interactions"
	"google.golang.org/genai/interactions/models/operations"

	openlit "github.com/openlit/openlit/sdk/go"
)

// sharedCase is a call that has to give the same span in every SDK.
type sharedCase struct {
	Name, Client, Method string
	Request              json.RawMessage
	Args                 []string
	Reply                any
	Expected             struct {
		Name, Kind string
		Attributes map[string]any
	}
}

// ignored differ between clients, as each has an address and a price list of its own.
func ignored(name string) bool {
	// The first three are what Anthropic's client records on its own.
	return strings.HasPrefix(name, "http.") || strings.HasPrefix(name, "url.") ||
		strings.HasPrefix(name, "anthropic.") || strings.HasPrefix(name, "server.") || strings.HasPrefix(name, "gen_ai.usage.cost") ||
		name == "gen_ai.response.time_to_first_chunk"
}

func TestSharedClients(t *testing.T) {
	data, err := os.ReadFile("../../shared/cases/clients.json")
	check(t, err)
	var shared struct{ Cases []sharedCase }
	check(t, json.Unmarshal(data, &shared))
	calls := map[string]func(*testing.T, sharedCase, *http.Client){
		"openai": callOpenAI, "anthropic": callAnthropic, "google-genai": callGoogle, "ollama": callOllama,
	}
	for _, item := range shared.Cases {
		t.Run(item.Name, func(t *testing.T) {
			start(t, openlit.Config{})
			calls[item.Client](t, item, item.server(t))
			span := only(t)
			if kind := strings.ToUpper(span.SpanKind().String()); span.Name() != item.Expected.Name || kind != item.Expected.Kind {
				t.Errorf("got %q (%s)", span.Name(), kind)
			}
			got := attributes(t, span)
			for key := range got {
				if _, ok := item.Expected.Attributes[key]; !ok && !ignored(key) {
					t.Errorf("%s was not expected: %s", key, encode(t, got[key]))
				}
			}
			expect(t, span, item.Expected.Name, item.Expected.Attributes)
		})
	}
}

func (c sharedCase) server(t *testing.T) *http.Client {
	t.Helper()
	events, isStream := c.Reply.([]any)
	if !isStream {
		return answering("application/json", encode(t, c.Reply))
	}
	var body strings.Builder
	for _, event := range events {
		fields, _ := event.(map[string]any)
		if kind, ok := fields["type"].(string); ok {
			body.WriteString("event: " + kind + "\n")
		}
		body.WriteString("data: " + encode(t, event) + "\n\n")
	}
	if c.Client == "openai" || strings.HasPrefix(c.Method, "interactions") {
		body.WriteString("data: [DONE]\n\n")
	}
	return answering("text/event-stream", body.String())
}

// request reads a case's request into the type a client has for it.
func request[T any](t *testing.T, item sharedCase) T {
	t.Helper()
	var given T
	check(t, json.Unmarshal(item.Request, &given))
	return given
}

type stream interface {
	Next() bool
	Err() error
}

func drain(t *testing.T, events stream) {
	t.Helper()
	for events.Next() { //nolint:revive // Reading is all there is to do.
	}
	check(t, events.Err())
}

func callOpenAI(t *testing.T, item sharedCase, server *http.Client) {
	client := openai.NewClient(option.WithHTTPClient(server), option.WithAPIKey("test"))
	ctx := context.Background()
	_, isStream := item.Reply.([]any)
	var err error
	switch item.Method {
	case "chat.completions.create":
		params := request[openai.ChatCompletionNewParams](t, item)
		if isStream {
			drain(t, client.Chat.Completions.NewStreaming(ctx, params))
		} else {
			_, err = client.Chat.Completions.New(ctx, params)
		}
	case "responses.create":
		params := request[responses.ResponseNewParams](t, item)
		// This type loses a list of inputs when it is read from JSON.
		whole := option.WithRequestBody("application/json", []byte(item.Request))
		if isStream {
			drain(t, client.Responses.NewStreaming(ctx, params, whole))
		} else {
			_, err = client.Responses.New(ctx, params, whole)
		}
	case "responses.retrieve":
		_, err = client.Responses.Get(ctx, item.Args[0], responses.ResponseGetParams{})
	case "embeddings.create":
		_, err = client.Embeddings.New(ctx, request[openai.EmbeddingNewParams](t, item))
	case "completions.create":
		_, err = client.Completions.New(ctx, request[openai.CompletionNewParams](t, item))
	case "images.generate":
		_, err = client.Images.Generate(ctx, request[openai.ImageGenerateParams](t, item))
	default:
		t.Fatalf("no call for %s", item.Method)
	}
	check(t, err)
}

func callAnthropic(t *testing.T, item sharedCase, server *http.Client) {
	client := anthropic.NewClient(anthropicoption.WithHTTPClient(server), anthropicoption.WithAPIKey("test"))
	params := request[anthropic.MessageNewParams](t, item)
	// This type turns a tool's text into a list of parts when it is read from JSON.
	whole := anthropicoption.WithRequestBody("application/json", []byte(item.Request))
	if _, isStream := item.Reply.([]any); isStream {
		drain(t, client.Messages.NewStreaming(context.Background(), params, whole))
		return
	}
	_, err := client.Messages.New(context.Background(), params, whole)
	check(t, err)
}

func callGoogle(t *testing.T, item sharedCase, server *http.Client) {
	ctx := context.Background()
	client, err := genai.NewClient(ctx, &genai.ClientConfig{
		APIKey: "test", HTTPClient: server, Backend: genai.BackendGeminiAPI,
	})
	check(t, err)
	var given struct{ Model, Contents string }
	if item.Request != nil {
		check(t, json.Unmarshal(item.Request, &given))
	}
	switch item.Method {
	case "models.generate_content":
		// Written out, as this client has names of its own for the settings.
		_, err = client.Models.GenerateContent(ctx, given.Model, genai.Text(given.Contents), &genai.GenerateContentConfig{
			Temperature: genai.Ptr[float32](0.5), TopP: genai.Ptr[float32](0.9), TopK: genai.Ptr[float32](5),
			MaxOutputTokens: 50, StopSequences: []string{"END"}, ResponseMIMEType: "application/json",
			SystemInstruction: genai.NewContentFromText("Be brief", genai.RoleUser),
			Tools: []*genai.Tool{{FunctionDeclarations: []*genai.FunctionDeclaration{{
				Name: "weather", Description: "Look up", Parameters: &genai.Schema{
					Type: genai.TypeObject, Properties: map[string]*genai.Schema{"city": {Type: genai.TypeString}},
				},
			}}}},
		})
	case "models.generate_content_stream":
		for _, err := range client.Models.GenerateContentStream(ctx, given.Model, genai.Text(given.Contents), nil) {
			check(t, err)
		}
	case "models.embed_content":
		_, err = client.Models.EmbedContent(ctx, given.Model, genai.Text(given.Contents),
			&genai.EmbedContentConfig{OutputDimensionality: genai.Ptr[int32](1)})
	case "interactions.create":
		body := operations.NewCreateInteractionRequestBody(request[interactions.CreateModelInteraction](t, item))
		answer, failed := client.Interactions.Create(ctx, operations.CreateInteractionRequest{Body: body})
		check(t, failed)
		if answer.InteractionSSEStreamEvent != nil {
			drain(t, answer.InteractionSSEStreamEvent)
		}
	case "interactions.get":
		_, err = client.Interactions.Get(ctx, operations.GetInteractionByIDRequest{ID: item.Args[0]})
	default:
		t.Fatalf("no call for %s", item.Method)
	}
	check(t, err)
}

func callOllama(t *testing.T, item sharedCase, server *http.Client) {
	address, _ := url.Parse("http://localhost:11434")
	client := ollama.NewClient(address, server)
	ctx := context.Background()
	var err error
	switch item.Method {
	case "chat":
		given := request[ollama.ChatRequest](t, item)
		// This client streams unless told not to, as Ollama itself does.
		given.Stream = new(bool)
		err = client.Chat(ctx, &given, func(ollama.ChatResponse) error { return nil })
	case "embed":
		given := request[ollama.EmbedRequest](t, item)
		_, err = client.Embed(ctx, &given)
	case "embeddings":
		given := request[ollama.EmbeddingRequest](t, item)
		_, err = client.Embeddings(ctx, &given)
	default:
		t.Fatalf("no call for %s", item.Method)
	}
	check(t, err)
}
