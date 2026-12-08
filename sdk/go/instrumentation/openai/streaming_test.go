package openai

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// A single SSE data line can exceed bufio.Scanner's 64 KiB default token size.
func TestChatCompletion_Streaming_LongLine(t *testing.T) {
	long := strings.Repeat("a", 100*1024)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"%s\"}}]}\n\n", long)
		fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer srv.Close()

	initSDK(t)
	client := NewClient("sk-test", WithBaseURL(srv.URL))

	stream, err := client.CreateChatCompletionStream(context.Background(), ChatCompletionRequest{
		Model:    "gpt-4o-mini",
		Messages: []ChatMessage{{Role: "user", Content: "Hi"}},
	})
	if err != nil {
		t.Fatalf("CreateChatCompletionStream: %v", err)
	}
	defer stream.Close() //nolint:errcheck

	accumulated := ""
	for {
		chunk, err := stream.Recv()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatalf("stream.Recv: %v", err)
		}
		if len(chunk.Choices) > 0 {
			accumulated += chunk.Choices[0].Delta.Content
		}
	}

	if accumulated != long {
		t.Errorf("want %d bytes of content, got %d", len(long), len(accumulated))
	}
}
