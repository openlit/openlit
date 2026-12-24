// Package wire recognises requests to model providers and databases, and reads what is
// said in them.
//
// Go clients cannot be patched, but nearly all of them take an *http.Client. Recording
// there covers each of them with the same code, and needs none of them as a dependency.
package wire

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"strconv"
	"sync"

	"go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp"

	"github.com/openlit/openlit/sdk/go/internal/genai"
)

// Transport records the requests it knows and passes everything on unchanged.
//
// Each request is an HTTP span as well, below the one for what it asks, as in the other
// SDKs: it tells the address, the status and the time on the network.
type Transport struct {
	Base http.RoundTripper

	once sync.Once
	http http.RoundTripper
}

// recorded gives the transport beneath this one, with a span for each request.
func (t *Transport) recorded(base http.RoundTripper) http.RoundTripper {
	t.once.Do(func() {
		t.http = otelhttp.NewTransport(base, otelhttp.WithSpanNameFormatter(
			func(_ string, request *http.Request) string { return request.Method },
		))
	})
	return t.http
}

// recording marks a request in progress, so that a transport beneath this one does not
// record it a second time.
type recording struct{}

// exchange is one request, as an API's functions see it.
type exchange struct {
	*http.Request
	// provider is who answers, by gen_ai.provider.name.
	provider string
	body     object
	stream   bool
	op       *genai.Operation
	reader   reader
	// binary responses, such as speech, are not looked at.
	binary bool
	// without are keys of the response that are large and tell nothing.
	without []string
}

// reader takes in a response: all of it, or one event of a stream at a time.
type reader interface {
	// add tells whether there was new output in it: text, thoughts, media or tool calls.
	add(event object) bool
	finish(op *genai.Operation)
}

// RoundTrip implements http.RoundTripper.
func (t *Transport) RoundTrip(request *http.Request) (*http.Response, error) {
	base := t.Base
	if base == nil {
		base = http.DefaultTransport
	}
	settings := genai.Current()
	if settings == nil || request.Context().Value(recording{}) != nil {
		return base.RoundTrip(request)
	}
	if !settings.Skip["http"] {
		base = t.recorded(base)
	}
	start := route(request)
	if start == nil {
		return base.RoundTrip(request)
	}
	request, call, err := open(request, start)
	if err != nil {
		return nil, err
	}
	if call == nil {
		return base.RoundTrip(request)
	}
	response, err := base.RoundTrip(request)
	if err != nil {
		call.op.End(err)
		return response, err
	}
	if response.Body == nil || response.StatusCode == http.StatusSwitchingProtocols {
		call.op.End(nil)
		return response, nil
	}
	response.Body = newBody(response, call)
	return response, nil
}

// open reads the request and starts recording it. The request it gives must be sent
// instead of the one it got, whose body may have been used up.
func open(request *http.Request, start starter) (sent *http.Request, call *exchange, err error) {
	var source io.ReadCloser = http.NoBody
	if request.Body != nil && request.Body != http.NoBody {
		if source, err = copyOf(&request); err != nil {
			return nil, nil, err
		}
	}
	defer func() { _ = source.Close() }()
	// Whatever goes wrong from here on, the request still has to be sent.
	defer genai.Guard()
	sent = request
	opened := &exchange{Request: request, provider: providerOf(request), body: readRequest(request, source)}
	opened.stream = flag(opened.body["stream"])
	start(opened)
	if opened.op == nil {
		return sent, nil, nil
	}
	return request.WithContext(context.WithValue(opened.op.Context(), recording{}, true)), opened, nil
}

// copyOf gives a request's body to read, leaving one to send. The request is replaced,
// as a transport may not change it.
func copyOf(request **http.Request) (io.ReadCloser, error) {
	if (*request).GetBody != nil {
		return (*request).GetBody()
	}
	data, err := io.ReadAll((*request).Body)
	_ = (*request).Body.Close()
	if err != nil {
		return nil, err
	}
	*request = (*request).WithContext((*request).Context())
	(*request).Body = io.NopCloser(bytes.NewReader(data))
	return io.NopCloser(bytes.NewReader(data)), nil
}

// from settles who answers: the one its address tells, or else the one whose API it is.
// It gives false for those the app wants left alone.
func (c *exchange) from(fallback string) bool {
	if c.provider == "" {
		c.provider = fallback
	}
	settings := genai.Current()
	return settings != nil && !settings.Skip[c.provider]
}

// failure describes a response that says no.
func failure(status int, data []byte) error {
	failed := genai.Failure{Type: strconv.Itoa(status), Message: http.StatusText(status)}
	if value, err := genai.Decode(data); err == nil {
		// Google's streams put the error in a list.
		if items := list(value); len(items) > 0 {
			value = items[0]
		}
		if message := errorMessage(value); message != "" {
			failed.Message = message
		}
		if code := errorCode(value); code != "" {
			failed.Type = code
		}
	}
	return failed
}

// errorCode finds the provider's own name for an error. The status says less.
func errorCode(value any) string {
	for _, key := range []string{"code", "type"} {
		if code := text(get(value, "error", key)); code != "" {
			return code
		}
	}
	return ""
}

// errorMessage finds what an error says, wherever a provider puts that.
func errorMessage(value any) string {
	for _, path := range [][]string{{"error", "message"}, {"message"}, {"error"}, {"detail"}} {
		if message := text(get(value, path...)); message != "" {
			return message
		}
	}
	return ""
}
