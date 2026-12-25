package anthropic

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
func TestCreateMessage_Streaming_LongLine(t *testing.T) {
	long := strings.Repeat("a", 100*1024)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"%s\"}}\n\n", long)
		fmt.Fprint(w, "data: {\"type\":\"message_stop\"}\n\n")
	}))
	defer srv.Close()

	initSDK(t)
	client := NewClient("sk-test", WithBaseURL(srv.URL))

	stream, err := client.CreateMessageStream(context.Background(), MessageRequest{
		Model:     "claude-3-haiku-20240307",
		MaxTokens: 40,
		Messages:  []Message{{Role: "user", Content: "Hi"}},
	})
	if err != nil {
		t.Fatalf("CreateMessageStream: %v", err)
	}
	defer stream.Close() //nolint:errcheck

	accumulated := ""
	for {
		event, err := stream.Recv()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatalf("stream.Recv: %v", err)
		}
		if event.Delta != nil {
			accumulated += event.Delta.Text
		}
	}

	if accumulated != long {
		t.Errorf("want %d bytes of content, got %d", len(long), len(accumulated))
	}
}
