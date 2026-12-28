package tests

import (
	"context"
	"strings"
	"testing"

	"github.com/anthropics/anthropic-sdk-go"
	anthropicoption "github.com/anthropics/anthropic-sdk-go/option"
	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/bedrockruntime"
	"github.com/aws/aws-sdk-go-v2/service/bedrockruntime/types"
	coherego "github.com/cohere-ai/cohere-go/v2"
	"github.com/cohere-ai/cohere-go/v2/core"
	"github.com/cohere-ai/cohere-go/v2/option"
	cohere "github.com/cohere-ai/cohere-go/v2/v2"
	"github.com/tmc/langchaingo/llms"
	"github.com/tmc/langchaingo/llms/openai"
	"github.com/tmc/langchaingo/tools"

	openlit "github.com/openlit/openlit/sdk/go"
)

const completion = `{"id":"r1","model":"gpt-4o","choices":[{"index":0,"message":{"role":"assistant","content":"Hello"},
	"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}`

func TestLangChainGo(t *testing.T) {
	start(t, openlit.Config{})
	ctx, agent := openlit.StartAgent(context.Background(), openlit.Agent{Name: "helper", Session: "s1"})
	model, err := openai.New(openai.WithToken("test"), openai.WithModel("gpt-4o"),
		openai.WithHTTPClient(answering("application/json", completion)))
	check(t, err)
	_, err = llms.GenerateFromSinglePrompt(ctx, model, "Hi")
	check(t, err)
	var tool tools.Tool = openlit.WrapTool(tools.Calculator{})
	_, err = tool.Call(ctx, "1 + 2")
	check(t, err)
	agent.End(nil)

	ended := spans.Ended()
	if len(ended) != 3 {
		t.Fatalf("got %d spans, want one each for the model, the tool and the agent", len(ended))
	}
	expect(t, ended[0], "chat gpt-4o", map[string]any{"gen_ai.usage.input_tokens": 10.0, "gen_ai.conversation.id": "s1"})
	expect(t, ended[1], "execute_tool calculator", map[string]any{
		"gen_ai.tool.call.arguments": "1 + 2", "gen_ai.tool.call.result": map[string]any{"value": 3.0},
	})
	for _, child := range ended[:2] {
		if child.Parent().SpanID() != ended[2].SpanContext().SpanID() {
			t.Errorf("%q is not inside the agent", child.Name())
		}
	}
}

func TestBedrock(t *testing.T) {
	start(t, openlit.Config{})
	client := bedrockruntime.New(bedrockruntime.Options{
		Region: "eu-west-1", Credentials: credentials.NewStaticCredentialsProvider("test", "test", ""),
		HTTPClient: answering("application/json", `{"output":{"message":{"role":"assistant","content":[{"text":"Hello"}]}},
			"stopReason":"end_turn","usage":{"inputTokens":10,"outputTokens":5,"totalTokens":15},"metrics":{"latencyMs":1}}`),
	})
	_, err := client.Converse(context.Background(), &bedrockruntime.ConverseInput{
		ModelId: aws.String("arn:aws:bedrock:eu-west-1:1:inference-profile/eu.amazon.nova-lite-v1:0"),
		Messages: []types.Message{{Role: types.ConversationRoleUser, Content: []types.ContentBlock{
			&types.ContentBlockMemberText{Value: "Hi"},
		}}},
	})
	check(t, err)
	expect(t, only(t), "chat arn:aws:bedrock:eu-west-1:1:inference-profile/eu.amazon.nova-lite-v1:0", map[string]any{
		"gen_ai.provider.name": "aws.bedrock", "gen_ai.usage.input_tokens": 10.0,
		"gen_ai.response.finish_reasons": []any{"stop"},
	})
}

func TestCohere(t *testing.T) {
	start(t, openlit.Config{})
	client := cohere.NewClient(core.NewRequestOptions(
		option.WithToken("test"), option.WithHTTPClient(answering("application/json", `{"id":"r1","finish_reason":"COMPLETE",
			"message":{"role":"assistant","content":[{"type":"text","text":"Hello"}]},
			"usage":{"billed_units":{"input_tokens":10,"output_tokens":5}}}`)),
	))
	_, err := client.Chat(context.Background(), &coherego.V2ChatRequest{
		Model: "command-r", Messages: coherego.ChatMessages{{Role: "user", User: &coherego.UserMessageV2{
			Content: &coherego.UserMessageV2Content{String: "Hi"},
		}}},
	}, option.WithMaxAttempts(1))
	check(t, err)
	expect(t, only(t), "chat command-r", map[string]any{"gen_ai.provider.name": "cohere", "gen_ai.usage.output_tokens": 5.0})
}

const message = `{"id":"m1","type":"message","role":"assistant","model":"claude-sonnet-4-5","stop_reason":"end_turn",
	"content":[{"type":"text","text":"Hello"}],"usage":{"input_tokens":10,"output_tokens":5}}`

// Anthropic's client records on its own. A call must still be one span, with what OpenLIT
// adds, and content only where the app wants it.
func TestAnthropicsOwnTelemetry(t *testing.T) {
	ask := func() {
		client := anthropic.NewClient(anthropicoption.WithHTTPClient(answering("application/json", message)),
			anthropicoption.WithAPIKey("test"))
		_, err := client.Messages.New(context.Background(), anthropic.MessageNewParams{
			Model: "claude-sonnet-4-5", MaxTokens: 9,
			Messages: []anthropic.MessageParam{anthropic.NewUserMessage(anthropic.NewTextBlock("Hi"))},
		})
		check(t, err)
	}
	t.Run("one span", func(t *testing.T) {
		start(t, openlit.Config{})
		ask()
		span := only(t)
		expect(t, span, "chat claude-sonnet-4-5", nil)
		if got := attributes(t, span); got["gen_ai.usage.cost"] == nil || got["gen_ai.output.messages"] == nil {
			t.Errorf("got %v", got)
		}
	})
	// The client ends its span when a stream stops, before OpenLIT hears of it.
	for reason, last := range map[string]string{
		"interrupted": "", "error": "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Too busy\"}}\n\n",
	} {
		t.Run(reason, func(t *testing.T) {
			start(t, openlit.Config{})
			client := anthropic.NewClient(anthropicoption.WithAPIKey("test"), anthropicoption.WithHTTPClient(answering("text/event-stream",
				"event: message_start\ndata: {\"type\":\"message_start\",\"message\":"+strings.NewReplacer("\n", "", `"stop_reason":"end_turn",`, "").Replace(message)+"}\n\n"+last)))
			events := client.Messages.NewStreaming(context.Background(), anthropic.MessageNewParams{
				Model: "claude-sonnet-4-5", MaxTokens: 9,
				Messages: []anthropic.MessageParam{anthropic.NewUserMessage(anthropic.NewTextBlock("Hi"))},
			})
			events.Next()
			if last != "" {
				events.Next()
			}
			_ = events.Close()
			got := attributes(t, only(t))
			for _, key := range []string{"gen_ai.input.messages", "gen_ai.usage.cost", "gen_ai.usage.input_tokens", "openlit.agent.version_hash"} {
				if got[key] == nil {
					t.Errorf("%s is missing", key)
				}
			}
			if reasons := encode(t, got["gen_ai.response.finish_reasons"]); reasons != `["`+reason+`"]` {
				t.Errorf("got the reasons %s", reasons)
			}
		})
	}
	t.Run("without content", func(t *testing.T) {
		start(t, openlit.Config{DisableMessageContent: true})
		ask()
		if got := attributes(t, only(t)); got["gen_ai.output.messages"] != nil || got["gen_ai.usage.cost"] == nil {
			t.Errorf("got %v", got)
		}
	})
	t.Run("left alone", func(t *testing.T) {
		t.Setenv("ANTHROPIC_OPEN_TELEMETRY", "")
		start(t, openlit.Config{DisabledInstrumentors: []string{"anthropic"}})
		ask()
		if ended := spans.Ended(); len(ended) != 0 {
			t.Errorf("got %d spans", len(ended))
		}
	})
}
