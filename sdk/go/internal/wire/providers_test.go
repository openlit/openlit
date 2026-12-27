package wire

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"hash/crc32"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"

	"go.opentelemetry.io/otel/codes"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"

	"github.com/openlit/openlit/sdk/go/internal/genai"
)

// parse reads JSON written in a test.
func parse(t *testing.T, given string) any {
	t.Helper()
	value, err := genai.Decode([]byte(given))
	if err != nil {
		t.Fatalf("%v in %s", err, given)
	}
	return value
}

func TestSharedMessages(t *testing.T) {
	var cases []struct {
		Name            string
		Input, Expected json.RawMessage
	}
	data, err := os.ReadFile("../../../shared/cases/messages.json")
	if err == nil {
		err = json.Unmarshal(data, &cases)
	}
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range cases {
		t.Run(item.Name, func(t *testing.T) {
			got := parse(t, genai.Encode(inputMessages(parse(t, string(item.Input)))))
			if want := parse(t, string(item.Expected)); genai.Encode(got) != genai.Encode(want) {
				t.Errorf("\ngot  %s\nwant %s", genai.Encode(got), genai.Encode(want))
			}
		})
	}
}

// amazonStream encodes events as application/vnd.amazon.eventstream has them.
func amazonStream(events ...[2]string) *reply {
	var body bytes.Buffer
	for _, event := range events {
		name := ":event-type"
		headers := append([]byte{byte(len(name))}, name...)
		headers = append(headers, 7)
		headers = binary.BigEndian.AppendUint16(headers, uint16(len(event[0])))
		headers = append(headers, event[0]...)
		frame := binary.BigEndian.AppendUint32(nil, uint32(16+len(headers)+len(event[1])))
		frame = binary.BigEndian.AppendUint32(frame, uint32(len(headers)))
		frame = binary.BigEndian.AppendUint32(frame, crc32.ChecksumIEEE(frame))
		frame = append(append(frame, headers...), event[1]...)
		body.Write(binary.BigEndian.AppendUint32(frame, crc32.ChecksumIEEE(frame)))
	}
	return &reply{contentType: "application/vnd.amazon.eventstream", body: body.String()}
}

func responds(body string) *reply { return &reply{contentType: "application/json", body: body} }

// TestProviders has the APIs that the shared cases leave out. Each must give one span
// with at least these attributes.
func TestProviders(t *testing.T) {
	bedrockHost := "https://bedrock-runtime.eu-west-1.amazonaws.com/model/anthropic.claude-3-haiku-20240307-v1%3A0/"
	inner := `{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}`
	cases := map[string]struct {
		method, url, request string
		server               *reply
		span                 string
		want                 string
	}{
		"Bedrock converse": {
			url: bedrockHost + "converse",
			request: `{"system":[{"text":"Be brief"}],"messages":[{"role":"user","content":[{"text":"Weather?"}]}],
				"inferenceConfig":{"maxTokens":50,"temperature":0.5},
				"toolConfig":{"tools":[{"toolSpec":{"name":"weather","description":"Look up","inputSchema":{"json":{"type":"object"}}}}]}}`,
			server: responds(`{"output":{"message":{"role":"assistant","content":[{"text":"Let me look"},
				{"toolUse":{"toolUseId":"c1","name":"weather","input":{"city":"Paris"}}}]}},"stopReason":"tool_use",
				"usage":{"inputTokens":10,"outputTokens":5,"cacheReadInputTokens":3}}`),
			span: "chat anthropic.claude-3-haiku-20240307-v1:0",
			want: `{"gen_ai.provider.name":"aws.bedrock","gen_ai.request.model":"anthropic.claude-3-haiku-20240307-v1:0",
				"gen_ai.request.max_tokens":50,"gen_ai.request.temperature":0.5,"gen_ai.response.finish_reasons":["tool_call"],
				"gen_ai.usage.input_tokens":13,"gen_ai.usage.cache_read.input_tokens":3,"gen_ai.usage.output_tokens":5,
				"gen_ai.system_instructions":[{"type":"text","content":"Be brief"}],
				"gen_ai.tool.definitions":[{"type":"function","name":"weather","description":"Look up","parameters":{"type":"object"}}],
				"gen_ai.output.messages":[{"role":"assistant","finish_reason":"tool_call","parts":[{"type":"text","content":"Let me look"},
				{"type":"tool_call","id":"c1","name":"weather","arguments":{"city":"Paris"}}]}]}`,
		},
		"Bedrock converse, streamed": {
			url: bedrockHost + "converse-stream", request: `{"messages":[{"role":"user","content":[{"text":"Hi"}]}]}`,
			server: amazonStream(
				[2]string{"messageStart", `{"role":"assistant"}`},
				[2]string{"contentBlockDelta", `{"contentBlockIndex":0,"delta":{"text":"Hel"}}`},
				[2]string{"contentBlockDelta", `{"contentBlockIndex":0,"delta":{"text":"lo"}}`},
				[2]string{"contentBlockStart", `{"contentBlockIndex":1,"start":{"toolUse":{"toolUseId":"c1","name":"weather"}}}`},
				[2]string{"contentBlockDelta", `{"contentBlockIndex":1,"delta":{"toolUse":{"input":"{\"city\":"}}}`},
				[2]string{"contentBlockDelta", `{"contentBlockIndex":1,"delta":{"toolUse":{"input":"\"Paris\"}"}}}`},
				[2]string{"messageStop", `{"stopReason":"end_turn"}`},
				[2]string{"metadata", `{"usage":{"inputTokens":10,"outputTokens":5}}`},
			),
			span: "chat anthropic.claude-3-haiku-20240307-v1:0",
			want: `{"gen_ai.request.stream":true,"gen_ai.usage.input_tokens":10,"gen_ai.usage.output_tokens":5,
				"gen_ai.output.messages":[{"role":"assistant","finish_reason":"stop","parts":[{"type":"text","content":"Hello"},
				{"type":"tool_call","id":"c1","name":"weather","arguments":{"city":"Paris"}}]}]}`,
		},
		"Bedrock invoke, streamed": {
			url:     bedrockHost + "invoke-with-response-stream",
			request: `{"anthropic_version":"bedrock-2023-05-31","max_tokens":9,"messages":[{"role":"user","content":"Hi"}]}`,
			server: amazonStream(
				[2]string{"chunk", `{"bytes":"` + base64.StdEncoding.EncodeToString([]byte(
					`{"type":"message_start","message":{"id":"m1","usage":{"input_tokens":10,"output_tokens":1}}}`)) + `"}`},
				[2]string{"chunk", `{"bytes":"` + base64.StdEncoding.EncodeToString([]byte(inner)) + `"}`},
			),
			span: "chat anthropic.claude-3-haiku-20240307-v1:0",
			want: `{"gen_ai.provider.name":"aws.bedrock","gen_ai.response.id":"m1","gen_ai.request.max_tokens":9,
				"gen_ai.usage.input_tokens":10,"gen_ai.usage.output_tokens":5,"gen_ai.response.finish_reasons":["stop"]}`,
		},
		"Cohere": {
			url:     "https://api.cohere.com/v2/chat",
			request: `{"model":"command-r","messages":[{"role":"user","content":"Hi"}],"p":0.9,"k":5}`,
			server: responds(`{"id":"r1","finish_reason":"COMPLETE","message":{"role":"assistant","content":[{"type":"text","text":"Hello"}]},
				"usage":{"billed_units":{"input_tokens":10,"output_tokens":5},"tokens":{"input_tokens":70,"output_tokens":7}}}`),
			span: "chat command-r",
			want: `{"gen_ai.provider.name":"cohere","gen_ai.response.id":"r1","gen_ai.response.finish_reasons":["stop"],
				"gen_ai.request.top_p":0.9,"gen_ai.request.top_k":5,"gen_ai.usage.input_tokens":10,"gen_ai.usage.output_tokens":5,
				"gen_ai.output.messages":[{"role":"assistant","finish_reason":"stop","parts":[{"type":"text","content":"Hello"}]}]}`,
		},
		"Cohere, streamed": {
			url:     "https://api.cohere.com/v2/chat",
			request: `{"model":"command-r","stream":true,"messages":[{"role":"user","content":"Hi"}]}`,
			server: eventStream([]any{
				parse(t, `{"type":"message-start","id":"r1","delta":{"message":{"role":"assistant"}}}`),
				parse(t, `{"type":"tool-plan-delta","delta":{"message":{"tool_plan":"I will look"}}}`),
				parse(t, `{"type":"tool-call-start","index":0,"delta":{"message":{"tool_calls":{"id":"c1","type":"function","function":{"name":"weather","arguments":""}}}}}`),
				parse(t, `{"type":"tool-call-delta","index":0,"delta":{"message":{"tool_calls":{"function":{"arguments":"{\"city\":\"Paris\"}"}}}}}`),
				parse(t, `{"type":"message-end","delta":{"finish_reason":"TOOL_CALL","usage":{"billed_units":{"input_tokens":10,"output_tokens":5}}}}`),
			}),
			span: "chat command-r",
			want: `{"gen_ai.response.id":"r1","gen_ai.usage.input_tokens":10,"gen_ai.usage.output_tokens":5,
				"gen_ai.output.messages":[{"role":"assistant","finish_reason":"tool_call","parts":[{"type":"reasoning","content":"I will look"},
				{"type":"tool_call","id":"c1","name":"weather","arguments":{"city":"Paris"}}]}]}`,
		},
		"Cohere's first API": {
			url:     "https://api.cohere.com/v1/chat",
			request: `{"model":"command-r","message":"And now?","chat_history":[{"role":"CHATBOT","message":"Hello"}],"preamble":"Be brief"}`,
			server:  responds(`{"generation_id":"g1","text":"Yes","finish_reason":"COMPLETE","meta":{"billed_units":{"input_tokens":10,"output_tokens":5}}}`),
			span:    "chat command-r",
			want: `{"gen_ai.system_instructions":[{"type":"text","content":"Be brief"}],"gen_ai.usage.input_tokens":10,
				"gen_ai.input.messages":[{"role":"assistant","parts":[{"type":"text","content":"Hello"}]},{"role":"user","parts":[{"type":"text","content":"And now?"}]}],
				"gen_ai.output.messages":[{"role":"assistant","finish_reason":"stop","parts":[{"type":"text","content":"Yes"}]}]}`,
		},
		"Cohere embeddings": {
			url:     "https://api.cohere.com/v2/embed",
			request: `{"model":"embed-v4","texts":["a"],"embedding_types":["float"],"output_dimension":256}`,
			server:  responds(`{"id":"e1","embeddings":{"float":[[1]]},"meta":{"billed_units":{"input_tokens":10}}}`),
			span:    "embeddings embed-v4",
			want: `{"gen_ai.provider.name":"cohere","gen_ai.usage.input_tokens":10,"gen_ai.request.encoding_formats":["float"],
				"gen_ai.embeddings.dimension.count":256}`,
		},
		"OCI": {
			url: "https://inference.generativeai.us-chicago-1.oci.oraclecloud.com/20231130/actions/chat",
			request: `{"servingMode":{"servingType":"ON_DEMAND","modelId":"meta.llama-3"},"chatRequest":{"apiFormat":"GENERIC","maxTokens":50,
				"messages":[{"role":"USER","content":[{"type":"TEXT","text":"Hi"}]}]}}`,
			server: responds(`{"modelId":"meta.llama-3","chatResponse":{"apiFormat":"GENERIC","choices":[{"index":0,"finishReason":"stop",
				"message":{"role":"ASSISTANT","content":[{"type":"TEXT","text":"Hello"}]}}],"usage":{"promptTokens":10,"completionTokens":5}}}`),
			span: "chat meta.llama-3",
			want: `{"gen_ai.provider.name":"oracle_cloud.generative_ai","gen_ai.request.max_tokens":50,"gen_ai.usage.input_tokens":10,
				"gen_ai.output.messages":[{"role":"assistant","finish_reason":"stop","parts":[{"type":"text","content":"Hello"}]}]}`,
		},
		"Ollama, streamed as lines": {
			url: "http://localhost:11434/api/chat", request: `{"model":"llama3","messages":[{"role":"user","content":"Hi"}],"options":{"num_predict":-1}}`,
			server: &reply{contentType: "application/x-ndjson", body: `{"model":"llama3","message":{"role":"assistant","content":"Hel"},"done":false}
{"model":"llama3","message":{"role":"assistant","content":"lo"},"done":false}
{"model":"llama3","message":{"role":"assistant","content":""},"done":true,"done_reason":"stop","prompt_eval_count":10,"eval_count":5}
`},
			span: "chat llama3",
			want: `{"gen_ai.provider.name":"ollama","gen_ai.request.stream":true,"gen_ai.request.max_tokens":null,"server.address":"localhost","server.port":11434,
				"gen_ai.usage.input_tokens":10,"gen_ai.usage.output_tokens":5,
				"gen_ai.output.messages":[{"role":"assistant","finish_reason":"stop","parts":[{"type":"text","content":"Hello"}]}]}`,
		},
		"Ollama's tool calls, which it does not number, and its cache": {
			url: "http://localhost:11434/api/chat", request: `{"model":"llama3","messages":[{"role":"user","content":"Hi"}]}`,
			server: &reply{contentType: "application/x-ndjson", body: `{"model":"llama3","message":{"role":"assistant","tool_calls":[{"function":{"name":"weather","arguments":{"city":"Oslo"}}}]},"done":false}
{"model":"llama3","message":{"role":"assistant","tool_calls":[{"function":{"name":"weather","arguments":{"city":"Rome"}}}]},"done":false}
{"model":"llama3","message":{"role":"assistant","content":""},"done":true,"done_reason":"stop","prompt_eval_count":10,"prompt_eval_cached_count":8,"eval_count":5}
`},
			span: "chat llama3",
			want: `{"gen_ai.usage.input_tokens":10,"gen_ai.usage.cache_read.input_tokens":8,
				"gen_ai.output.messages":[{"role":"assistant","finish_reason":"stop","parts":[
					{"type":"tool_call","name":"weather","arguments":{"city":"Oslo"}},{"type":"tool_call","name":"weather","arguments":{"city":"Rome"}}]}]}`,
		},
		"Claude, with a part of the prompt cached for an hour": {
			url: "https://api.anthropic.com/v1/messages", request: `{"model":"claude-opus-5-6","max_tokens":9,"messages":[{"role":"user","content":"Hi"}]}`,
			server: responds(`{"id":"m1","content":[{"type":"text","text":"Hello"}],"stop_reason":"end_turn","usage":{"input_tokens":0,"output_tokens":0,
				"cache_creation_input_tokens":2000,"cache_creation":{"ephemeral_5m_input_tokens":1000,"ephemeral_1h_input_tokens":1000}}}`),
			span: "chat claude-opus-5-6", want: `{"gen_ai.usage.cache_write.input_tokens":2000,"gen_ai.usage.cost":0.013}`,
		},
		"Bedrock's Converse, with a part of the prompt cached for an hour": {
			url:     "https://bedrock-runtime.us-east-1.amazonaws.com/model/claude-opus-5-6/converse",
			request: `{"messages":[{"role":"user","content":[{"text":"Hi"}]}]}`,
			server: responds(`{"output":{"message":{"role":"assistant","content":[{"text":"Hello"}]}},"stopReason":"end_turn","usage":{"inputTokens":0,"outputTokens":0,
				"cacheWriteInputTokens":2000,"cacheDetails":[{"ttl":"5m","inputTokens":1000},{"ttl":"1h","inputTokens":1000}]}}`),
			span: "chat claude-opus-5-6", want: `{"gen_ai.usage.cache_write.input_tokens":2000,"gen_ai.usage.cost":0.013}`,
		},
		"Gemini on Vertex AI": {
			url:     "https://eu-aiplatform.googleapis.com/v1/projects/p/locations/eu/publishers/google/models/gemini-2.5-flash:generateContent",
			request: `{"contents":[{"role":"user","parts":[{"text":"Hi"}]}]}`,
			server: responds(`{"candidates":[{"content":{"role":"model","parts":[{"text":"Hello"}]},"finishReason":"STOP"}],
				"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":5}}`),
			span: "generate_content gemini-2.5-flash",
			want: `{"gen_ai.provider.name":"gcp.vertex_ai","gen_ai.usage.input_tokens":10,"gen_ai.usage.output_tokens":5}`,
		},
		"Claude on Vertex AI": {
			url:     "https://eu-aiplatform.googleapis.com/v1/projects/p/locations/eu/publishers/anthropic/models/claude-3@1:rawPredict",
			request: `{"anthropic_version":"vertex-2023-10-16","max_tokens":9,"messages":[{"role":"user","content":"Hi"}]}`,
			server:  responds(`{"id":"m1","content":[{"type":"text","text":"Hello"}],"stop_reason":"end_turn","usage":{"input_tokens":10,"output_tokens":5}}`),
			span:    "chat claude-3@1",
			want:    `{"gen_ai.provider.name":"gcp.vertex_ai","gen_ai.usage.input_tokens":10,"gen_ai.response.id":"m1"}`,
		},
		"a provider that speaks OpenAI's API": {
			url: "https://api.groq.com/openai/v1/chat/completions", request: `{"model":"m","messages":[{"role":"user","content":"Hi"}]}`,
			server: responds(`{"id":"r1","choices":[{"message":{"content":"Hello"},"finish_reason":"stop"}]}`),
			span:   "chat m", want: `{"gen_ai.provider.name":"groq","server.address":"api.groq.com","server.port":443}`,
		},
		"Groq, with counts of its cache": {
			url: "https://api.groq.com/openai/v1/chat/completions", request: `{"model":"m","messages":[{"role":"user","content":"Hi"}]}`,
			server: responds(`{"id":"r1","choices":[{"message":{"content":"Hello"},"finish_reason":"stop"}],
				"usage":{"prompt_tokens":100,"completion_tokens":50},"x_groq":{"id":"req_1","usage":{"dram_cached_tokens":5}}}`),
			span: "chat m", want: `{"gen_ai.usage.input_tokens":100,"gen_ai.usage.output_tokens":50}`,
		},
		"Groq, streamed": {
			url:     "https://api.groq.com/openai/v1/chat/completions",
			request: `{"model":"m","stream":true,"messages":[{"role":"user","content":"Hi"}]}`,
			server: eventStream(parse(t, `[
				{"id":"r1","choices":[{"index":0,"delta":{"role":"assistant","content":"Hello"}}],"x_groq":{"id":"req_1"}},
				{"id":"r1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],
					"x_groq":{"id":"req_1","usage":{"prompt_tokens":100,"completion_tokens":50}}},
				{"id":"r1","choices":[]}]`).([]any)),
			span: "chat m", want: `{"gen_ai.usage.input_tokens":100,"gen_ai.usage.output_tokens":50}`,
		},
		"Azure": {
			url:     "https://x.openai.azure.com/openai/deployments/d/chat/completions?api-version=1",
			request: `{"model":"m","messages":[{"role":"user","content":"Hi"}]}`,
			server:  responds(`{"id":"r1","choices":[]}`), span: "chat m", want: `{"gen_ai.provider.name":"azure.ai.openai"}`,
		},
		"ElevenLabs": {
			url: "https://api.elevenlabs.io/v1/text-to-speech/v1?output_format=mp3", request: `{"text":"Hello","model_id":"eleven_v3"}`,
			server: &reply{contentType: "audio/mpeg", body: "\x00\x01"}, span: "generate_content eleven_v3",
			want: `{"gen_ai.provider.name":"elevenlabs","gen_ai.output.type":"speech"}`,
		},
		"Firecrawl": {
			url:     "https://api.firecrawl.dev/v2/scrape",
			request: `{"url":"https://a.test","headers":{"Authorization":"secret"}}`,
			server:  responds(`{"success":true,"data":{"markdown":"# A","html":"<h1>"}}`), span: "execute_tool firecrawl_scrape",
			want: `{"gen_ai.tool.name":"firecrawl_scrape","gen_ai.tool.type":"extension","gen_ai.tool.call.arguments":{"url":"https://a.test"},
				"gen_ai.tool.call.result":{"value":{"success":true,"data":{"markdown":"# A"}}}}`,
		},
		"Qdrant": {
			url: "http://localhost:6333/collections/docs/points/query", request: `{"query":[0.1],"limit":3}`,
			server: responds(`{"result":{"points":[{"id":1},{"id":2}]},"status":"ok"}`), span: "query_points docs",
			want: `{"db.system.name":"qdrant","db.collection.name":"docs","db.operation.name":"query_points","db.response.returned_rows":2,
				"server.address":"localhost","server.port":6333}`,
		},
		"Qdrant, writing": {
			method: http.MethodPut, url: "http://localhost:6333/collections/docs/points?wait=true",
			request: `{"points":[{"id":1},{"id":2}]}`, server: responds(`{"result":{"status":"completed"}}`), span: "upsert docs",
			want: `{"db.operation.batch.size":2}`,
		},
		"Chroma": {
			url:     "http://localhost:8000/api/v2/tenants/t/databases/d/collections/c1/query",
			request: `{"query_embeddings":[[1],[2]],"n_results":2}`, server: responds(`{"ids":[["a","b"],["c"]]}`), span: "query c1",
			want: `{"db.system.name":"chroma","db.namespace":"d","db.operation.batch.size":2,"db.response.returned_rows":3}`,
		},
		"Astra DB": {
			url: "https://abc-us-east1.apps.astra.datastax.com/api/json/v1/ks/docs", request: `{"find":{"filter":{"a":1}}}`,
			server: responds(`{"data":{"documents":[{"_id":"a"},{"_id":"b"}],"nextPageState":null}}`), span: "find docs",
			want: `{"db.system.name":"astra","db.collection.name":"docs","db.namespace":"ks","db.response.returned_rows":2}`,
		},
		"Astra DB, failing": {
			url: "https://abc-us-east1.apps.astra.datastax.com/api/json/v1/ks", request: `{"createCollection":{"name":"docs"}}`,
			server: responds(`{"errors":[{"errorCode":"TOO_MANY","message":"No"}]}`), span: "create_collection docs",
			want: `{"error.type":"TOO_MANY"}`,
		},
		"Pinecone": {
			url: "https://docs-abc123.svc.aped-1.pinecone.io/query", request: `{"vector":[1],"topK":2,"namespace":"n"}`,
			server: responds(`{"matches":[{"id":"a"}],"namespace":"n"}`), span: "query docs",
			want: `{"db.system.name":"pinecone","db.collection.name":"docs","db.namespace":"n","db.response.returned_rows":1}`,
		},
	}
	cached, hour := 0.005, 0.008
	prices := genai.PriceTable{Chat: map[string]genai.ChatPrice{
		"claude-opus-5-6": {Prompt: 0.004, Completion: 0.02, CacheWrite: &cached, CacheWriteHour: &hour},
	}}
	for name, item := range cases {
		t.Run(name, func(t *testing.T) {
			spans := record(t, prices)
			if item.method == "" {
				item.method = http.MethodPost
			}
			send(t, item.server, item.method, item.url, parse(t, item.request))
			ended := spans.Ended()
			if len(ended) != 1 {
				t.Fatalf("%d spans", len(ended))
			}
			if ended[0].Name() != item.span {
				t.Errorf("got %q, want %q", ended[0].Name(), item.span)
			}
			got := recorded(ended[0])
			var want map[string]any
			if err := json.Unmarshal([]byte(item.want), &want); err != nil {
				t.Fatal(err)
			}
			for key, value := range want {
				if genai.Encode(got[key]) != genai.Encode(value) {
					t.Errorf("%s\ngot  %s\nwant %s", key, genai.Encode(got[key]), genai.Encode(value))
				}
			}
			if strings.Contains(genai.Encode(got), "secret") {
				t.Error("a credential was recorded")
			}
		})
	}
}

const (
	openaiURL = "https://api.openai.com/v1/chat/completions"
	question  = `{"model":"m","messages":[{"role":"user","content":"Hi"}]}`
)

func TestNotRecorded(t *testing.T) {
	spans := record(t, genai.PriceTable{})
	for _, item := range [][3]string{
		{http.MethodPost, "https://example.com/chat/completions", `{"text":"no model"}`},
		{http.MethodPost, "https://example.com/api/messages", `{"to":"someone"}`},
		{http.MethodGet, "https://example.com/v1/responses/5", ""},
		{http.MethodGet, "https://example.com/collections/shoes", ""},
		{http.MethodDelete, "https://example.com/collections/shoes", ""},
		{http.MethodPost, "https://api.openai.com/v1/files", `{"model":"m"}`},
		{http.MethodPost, "https://example.com/v1/embeddings", "not json"},
	} {
		request, _ := http.NewRequest(item[0], item[1], strings.NewReader(item[2]))
		response, err := (&Transport{Base: responds(`{}`)}).RoundTrip(request)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.Copy(io.Discard, response.Body)
		_ = response.Body.Close()
	}
	for _, span := range spans.Ended() {
		t.Errorf("recorded %q", span.Name())
	}
}

func TestErrors(t *testing.T) {
	spans := record(t, genai.PriceTable{})
	server := responds(`{"error":{"message":"Slow down","type":"rate_limit"}}`)
	server.status = http.StatusTooManyRequests
	send(t, server, http.MethodPost, openaiURL, parse(t, question))

	request, _ := http.NewRequest(http.MethodPost, openaiURL, strings.NewReader(question))
	response, err := (&Transport{Base: broken{}}).RoundTrip(request) //nolint:bodyclose // There is none.
	if response != nil || !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Errorf("the app got %v, %v", response, err)
	}
	ended := spans.Ended()
	if len(ended) != 2 {
		t.Fatalf("%d spans", len(ended))
	}
	if got := recorded(ended[0])["error.type"]; got != "rate_limit" || ended[0].Status().Description != "Slow down" {
		t.Errorf("got %v, %v", got, ended[0].Status())
	}
	if got := recorded(ended[1])["error.type"]; got == nil || ended[1].Status().Code != codes.Error {
		t.Errorf("got %v, %v", got, ended[1].Status())
	}
}

type broken struct{}

func (broken) RoundTrip(*http.Request) (*http.Response, error) { return nil, io.ErrUnexpectedEOF }

// stream sends a request whose answer is events, and reads the given number of them. With
// less than all of them the app stops there. With none it reads to the end.
func stream(t *testing.T, url string, read int, events ...string) map[string]any {
	t.Helper()
	metrics := sdkmetric.NewManualReader()
	spans := record(t, genai.PriceTable{}, func(settings *genai.Settings) {
		settings.Meter = sdkmetric.NewMeterProvider(sdkmetric.WithReader(metrics)).Meter("")
	})
	body := ""
	for _, event := range events {
		body += "data: " + event + "\n\n"
	}
	request, _ := http.NewRequest(http.MethodPost, url, strings.NewReader(`{"model":"m","stream":true,"messages":[{"role":"user","content":"Hi"}],"input":"Hi"}`))
	response, err := (&Transport{Base: &reply{contentType: "text/event-stream", body: body}}).RoundTrip(request)
	if err != nil {
		t.Fatal(err)
	}
	size := 0
	for _, event := range events[:read] {
		size += len("data: " + event + "\n\n")
	}
	if read == 0 {
		_, _ = io.Copy(io.Discard, response.Body)
	} else if _, err := io.ReadFull(response.Body, make([]byte, size)); err != nil {
		t.Fatal(err)
	}
	// Closing twice is allowed, and must not record twice.
	_ = response.Body.Close()
	_ = response.Body.Close()
	ended := spans.Ended()
	if len(ended) != 1 {
		t.Fatalf("%d spans", len(ended))
	}
	got := recorded(ended[0])
	got["status"] = ended[0].Status().Description
	var collected metricdata.ResourceMetrics
	if err := metrics.Collect(context.Background(), &collected); err != nil {
		t.Fatal(err)
	}
	for _, scope := range collected.ScopeMetrics {
		for _, metric := range scope.Metrics {
			if histogram, ok := metric.Data.(metricdata.Histogram[float64]); ok {
				got[metric.Name] = float64(histogram.DataPoints[0].Count)
				if model, ok := histogram.DataPoints[0].Attributes.Value("gen_ai.response.model"); ok {
					got[metric.Name+" model"] = model.AsString()
				}
			}
		}
	}
	return got
}

func TestStreamsThatStop(t *testing.T) {
	const responses, messages = "https://api.openai.com/v1/responses", "https://api.anthropic.com/v1/messages"
	hel, lo := `{"id":"r1","model":"m1","choices":[{"index":0,"delta":{"content":"Hel"}}]}`, `{"choices":[{"index":0,"delta":{"content":"lo"}}]}`
	begin := `{"type":"message_start","message":{"id":"r1","model":"m1","usage":{"input_tokens":10,"output_tokens":1}}}`
	block := `{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`
	said := `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}`
	created := `{"type":"response.created","response":{"id":"r1","model":"m1","status":"in_progress","output":[]}}`
	item := `{"type":"response.output_item.added","output_index":0,"item":{"type":"message","role":"assistant","content":[]}}`
	delta := `{"type":"response.output_text.delta","output_index":0,"delta":"Hel"}`
	for _, item := range []struct {
		name, url          string
		read               int
		events             []string
		said, reason, fail string
	}{
		{"closed by the app", openaiURL, 1, []string{hel, lo}, "Hel", "interrupted", ""},
		{"cut off", openaiURL, 0, []string{hel, lo}, "Hello", "error", ""},
		{"failed", openaiURL, 0, []string{hel, `{"error":{"code":"overloaded","message":"Too busy"}}`, lo}, "Hel", "error", "overloaded"},
		{"a message closed", messages, 3, []string{begin, block, said, said}, "Hel", "interrupted", ""},
		{"a message failed", messages, 0, []string{begin, block, said, `{"type":"error","error":{"type":"overloaded_error","message":"Too busy"}}`}, "Hel", "error", "overloaded_error"},
		{"a response closed", responses, 3, []string{created, item, delta, delta}, "Hel", "interrupted", ""},
		{"a response cut off", responses, 0, []string{created, item, delta}, "Hel", "error", ""},
	} {
		t.Run(item.name, func(t *testing.T) {
			got := stream(t, item.url, item.read, item.events...)
			compare(t, map[string]any{
				"output": got["gen_ai.output.messages"], "reasons": got["gen_ai.response.finish_reasons"],
				"error": got["error.type"], "id": got["gen_ai.response.id"],
			}, map[string]any{
				"output": []any{map[string]any{"role": "assistant", "finish_reason": item.reason,
					"parts": []any{map[string]any{"type": "text", "content": item.said}}}},
				"reasons": []any{item.reason}, "id": "r1", "error": map[bool]any{false: item.fail}[item.fail == ""],
			})
			if (got["status"] != "") != (item.fail != "") {
				t.Errorf("got the status %q", got["status"])
			}
		})
	}
}

// Only events that say something new are chunks.
func TestChunks(t *testing.T) {
	const first, next = "gen_ai.client.inference.time_to_first_chunk", "gen_ai.client.inference.time_per_output_chunk"
	for _, item := range []struct {
		name, url string
		events    []string
	}{
		{"chat", openaiURL, []string{
			`{"model":"m1","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}`,
			`{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c","function":{"name":"f","arguments":""}}]}}]}`,
			`{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{}"}}]}}]}`,
			`{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`, `{"choices":[],"usage":{"prompt_tokens":1}}`,
		}},
		{"message", "https://api.anthropic.com/v1/messages", []string{
			`{"type":"message_start","message":{"model":"m1","usage":{}}}`,
			`{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`, `{"type":"ping"}`,
			`{"type":"content_block_delta","index":0,"delta":{"text":"a"}}`, `{"type":"content_block_delta","index":0,"delta":{"text":"b"}}`,
			`{"type":"content_block_stop","index":0}`, `{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{}}`,
		}},
		{"response", "https://api.openai.com/v1/responses", []string{
			`{"type":"response.created","response":{"model":"m1"}}`,
			`{"type":"response.output_text.delta","output_index":0,"delta":"a"}`, `{"type":"response.output_text.delta","output_index":0,"delta":"b"}`,
			`{"type":"response.completed","response":{"model":"m1","status":"completed","output":[]}}`,
		}},
	} {
		t.Run(item.name, func(t *testing.T) {
			got := stream(t, item.url, 0, item.events...)
			if got[first] != 1.0 || got[next] != 1.0 || got[first+" model"] != "m1" || got[next+" model"] != "m1" {
				t.Errorf("got %v, %v by %v, %v", got[first], got[next], got[first+" model"], got[next+" model"])
			}
		})
	}
}

func TestGoogleKeepsImages(t *testing.T) {
	parts := googleParts(parse(t, `{"parts":[{"inlineData":{"mimeType":"image/png","data":"AAAA"}}]}`))
	if got := genai.Encode(parts); got != `[{"content":"AAAA","mime_type":"image/png","modality":"image","type":"blob"}]` {
		t.Errorf("got %s", got)
	}
}

func TestFetchIsTimed(t *testing.T) {
	metrics := sdkmetric.NewManualReader()
	spans := record(t, genai.PriceTable{}, func(settings *genai.Settings) {
		settings.Meter = sdkmetric.NewMeterProvider(sdkmetric.WithReader(metrics)).Meter("")
	})
	send(t, responds(`{"id":"resp_1","model":"m1","status":"cancelled","output":[]}`), http.MethodGet, "https://api.openai.com/v1/responses/resp_1", nil)
	var collected metricdata.ResourceMetrics
	if err := metrics.Collect(context.Background(), &collected); err != nil {
		t.Fatal(err)
	}
	if found := collected.ScopeMetrics[0].Metrics; len(found) != 1 || found[0].Name != "gen_ai.client.operation.duration" {
		t.Errorf("got %v", found)
	}
	if reasons := genai.Encode(recorded(spans.Ended()[0])["gen_ai.response.finish_reasons"]); reasons != `["interrupted"]` {
		t.Errorf("got %s", reasons)
	}
}

func TestGzip(t *testing.T) {
	spans := record(t, genai.PriceTable{})
	var packed bytes.Buffer
	writer := gzip.NewWriter(&packed)
	_, _ = writer.Write([]byte(`{"id":"r1","choices":[{"message":{"content":"Hello"},"finish_reason":"stop"}]}`))
	_ = writer.Close()
	server := roundTrip(func(request *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Request: request, Body: io.NopCloser(bytes.NewReader(packed.Bytes())), Header: http.Header{
			"Content-Type": {"application/json"}, "Content-Encoding": {"gzip"},
		}}, nil
	})
	request, _ := http.NewRequest(http.MethodPost, openaiURL, strings.NewReader(question))
	response, err := (&Transport{Base: server}).RoundTrip(request)
	if err != nil {
		t.Fatal(err)
	}
	got, _ := io.ReadAll(response.Body)
	_ = response.Body.Close()
	if !bytes.Equal(got, packed.Bytes()) {
		t.Error("the app got something else")
	}
	if id := recorded(spans.Ended()[0])["gen_ai.response.id"]; id != "r1" {
		t.Errorf("got %v", id)
	}
}

type roundTrip func(*http.Request) (*http.Response, error)

func (r roundTrip) RoundTrip(request *http.Request) (*http.Response, error) { return r(request) }

// A body that can be read only once must still arrive, and the app's request stays as is.
func TestBodyReadOnce(t *testing.T) {
	spans := record(t, genai.PriceTable{})
	server := responds(`{"id":"r1","choices":[]}`)
	request, _ := http.NewRequestWithContext(context.Background(), http.MethodPost, openaiURL, io.NopCloser(strings.NewReader(question)))
	original := request.Body
	response, err := (&Transport{Base: server}).RoundTrip(request)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, response.Body)
	_ = response.Body.Close()
	if server.sentBody != question || request.Body != original || len(spans.Ended()) != 1 {
		t.Errorf("sent %q, recorded %d", server.sentBody, len(spans.Ended()))
	}
}

// Every request is an HTTP span too, below the call it makes, and only once.
func TestHTTPSpans(t *testing.T) {
	spans := record(t, genai.PriceTable{}, func(settings *genai.Settings) { settings.Skip = nil })
	request, _ := http.NewRequest(http.MethodPost, openaiURL, strings.NewReader(question))
	response, err := (&Transport{Base: &Transport{Base: responds(`{"choices":[]}`)}}).RoundTrip(request)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, response.Body)
	_ = response.Body.Close()
	ended := spans.Ended()
	if len(ended) != 2 {
		t.Fatalf("%d spans", len(ended))
	}
	sent, call := ended[0], ended[1]
	if sent.Name() != http.MethodPost || sent.Parent().SpanID() != call.SpanContext().SpanID() {
		t.Errorf("got %q below %q", sent.Name(), call.Name())
	}
	if got := recorded(sent); got["http.response.status_code"] != 200.0 || got["url.full"] != openaiURL {
		t.Errorf("got %v", got)
	}
}

func TestOneTransportInsideAnother(t *testing.T) {
	spans := record(t, genai.PriceTable{})
	request, _ := http.NewRequest(http.MethodPost, openaiURL, strings.NewReader(question))
	response, err := (&Transport{Base: &Transport{Base: responds(`{"choices":[]}`)}}).RoundTrip(request)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, response.Body)
	_ = response.Body.Close()
	if len(spans.Ended()) != 1 {
		t.Errorf("%d spans", len(spans.Ended()))
	}
}

func TestWithoutContent(t *testing.T) {
	spans := record(t, genai.PriceTable{}, func(settings *genai.Settings) { settings.CaptureContent = false })
	send(t, responds(`{"id":"r1","choices":[{"message":{"content":"Hello"},"finish_reason":"stop"}]}`), http.MethodPost,
		openaiURL, parse(t, `{"model":"m","messages":[{"role":"system","content":"Secretly"},{"role":"user","content":"Hi"}],
			"tools":[{"type":"function","function":{"name":"weather"}}]}`))
	got := recorded(spans.Ended()[0])
	for _, key := range []string{"gen_ai.input.messages", "gen_ai.output.messages", "gen_ai.system_instructions"} {
		if got[key] != nil {
			t.Errorf("%s was recorded", key)
		}
	}
	if got["openlit.agent.version_hash"] == nil {
		t.Error("the hash needs no content on the span")
	}
}
