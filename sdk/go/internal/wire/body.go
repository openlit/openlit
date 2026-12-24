package wire

import (
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"

	semconv "go.opentelemetry.io/otel/semconv/v1.41.0"

	"github.com/openlit/openlit/sdk/go/internal/genai"
)

// errorLimit is how much of an error's explanation to keep.
const errorLimit = 64 << 10

// body looks at a response while the app reads it, and ends the recording with it.
type body struct {
	io.ReadCloser
	call   *exchange
	status int
	split  splitter
	gzip   bool

	mutex sync.Mutex
	data  []byte
	// done is set by a stream that says it is complete, and ended once that is recorded.
	done, ended bool
	// cut is set by a stream that stops without having said that it is complete.
	cut bool
	// model is who said to answer.
	model string
}

// splitter takes whole events off the front of data. It gives what is left.
type splitter func(data []byte, emit func(event []byte)) (rest []byte)

func newBody(response *http.Response, call *exchange) *body {
	read := &body{ReadCloser: response.Body, call: call, status: response.StatusCode}
	read.gzip = response.Header.Get("Content-Encoding") == "gzip"
	if read.status >= http.StatusBadRequest {
		return read
	}
	call.op.Answered = true
	switch kind, _, _ := strings.Cut(response.Header.Get("Content-Type"), ";"); strings.TrimSpace(kind) {
	case "text/event-stream":
		read.split = serverSentEvents
	case "application/x-ndjson", "application/jsonl":
		read.split = lines
	case "application/vnd.amazon.eventstream":
		read.split = amazonEvents
	}
	return read
}

// Read implements io.Reader.
func (b *body) Read(buffer []byte) (int, error) {
	n, err := b.ReadCloser.Read(buffer)
	b.mutex.Lock()
	defer b.mutex.Unlock()
	b.take(buffer[:n])
	switch err {
	case nil:
	case io.EOF:
		if _, unsaid := b.call.reader.(*readerFunc); b.split != nil && !unsaid && !b.ended {
			// Nothing said why it stopped, so it was cut off.
			b.cut = true
		}
		b.end(nil)
	default:
		b.end(err)
	}
	return n, err
}

// Close implements io.Closer. An app may close a response before its end.
func (b *body) Close() error {
	b.mutex.Lock()
	if b.split != nil && !b.ended {
		b.call.op.Unfinished = "interrupted"
	}
	b.end(nil)
	b.mutex.Unlock()
	return b.ReadCloser.Close()
}

func (b *body) take(data []byte) {
	defer genai.Guard()
	isError := b.status >= http.StatusBadRequest
	if len(data) == 0 || b.ended || (b.call.binary && !isError) || (isError && len(b.data) > errorLimit) {
		return
	}
	b.data = append(b.data, data...)
	if b.split != nil && !b.gzip {
		b.data = append(b.data[:0], b.split(b.data, b.event)...)
		if b.done {
			b.end(nil)
		}
	}
}

func (b *body) event(data []byte) {
	b.done = b.done || string(data) == "[DONE]"
	value, err := genai.Decode(data)
	event, ok := value.(object)
	if err != nil || !ok || b.done {
		return
	}
	if event["error"] != nil || event["type"] == "error" {
		kind := or(first(event["error"], "code", "type"), or(event["code"], "_OTHER"))
		b.call.op.Fail(kind, errorMessage(event))
		// It is the last thing a stream says, and clients stop reading at it.
		b.done = true
		return
	}
	output := b.call.reader.add(event)
	if b.model == "" {
		b.model = modelOf(event)
	}
	if output {
		// Early, as the metrics of each chunk have it too.
		b.call.op.Set(semconv.OpenAIResponseSystemFingerprint(text(event["system_fingerprint"])))
		b.call.op.Chunk(b.model)
	}
	if event["type"] == "message_start" && b.call.op.IsNative() {
		b.call.reader.finish(b.call.op)
		b.call.op.Progress()
	}
}

// modelOf finds which model says that it answers, in an event of any API.
func modelOf(event object) string {
	for _, path := range [][]string{{"model"}, {"modelVersion"}, {"modelId"}, {"message", "model"}, {"response", "model"}} {
		if model := text(get(event, path...)); model != "" {
			return model
		}
	}
	return ""
}

func (b *body) end(err error) {
	if b.ended {
		return
	}
	b.ended = true
	// Also when reading what was said fails, the span has to end.
	defer func() { b.call.op.End(err) }()
	defer genai.Guard()
	if b.gzip {
		if unzipped, failed := gzip.NewReader(bytes.NewReader(b.data)); failed == nil {
			b.data, _ = io.ReadAll(unzipped)
		}
	}
	if b.status >= http.StatusBadRequest {
		err = failure(b.status, b.data)
		return
	}
	if b.call.reader == nil {
		return
	}
	switch {
	case b.split != nil:
		// The last event may come without a line break.
		b.split(append(b.data, '\n'), b.event)
	case !b.call.binary:
		b.call.reader.add(decodeWithout(b.data, b.call.without))
	}
	b.call.reader.finish(b.call.op)
	if b.cut && len(b.call.op.Output) > 0 {
		b.call.op.Unfinished = "error"
	}
	b.data = nil
}

// decodeWithout parses an object, skipping what is large and tells nothing. Text that
// is not JSON, as a transcript can be, is given under "text".
func decodeWithout(data []byte, without []string) object {
	if len(without) == 0 {
		if value, err := genai.Decode(data); err == nil {
			switch value := value.(type) {
			case object:
				return value
			case []any:
				return object{"items": value}
			}
		}
		return object{"text": string(data)}
	}
	var raw map[string]json.RawMessage
	if json.Unmarshal(data, &raw) != nil {
		return object{}
	}
	result := make(object, len(raw))
	for _, key := range without {
		delete(raw, key)
	}
	for key, value := range raw {
		result[key], _ = genai.Decode(value)
	}
	return result
}

func lines(data []byte, emit func([]byte)) []byte {
	for {
		line, rest, found := bytes.Cut(data, []byte("\n"))
		if !found {
			return data
		}
		if line = bytes.TrimSpace(line); len(line) > 0 {
			emit(line)
		}
		data = rest
	}
}

// serverSentEvents reads the data of events. Every provider sends it on one line.
func serverSentEvents(data []byte, emit func([]byte)) []byte {
	return lines(data, func(line []byte) {
		if value, ok := bytes.CutPrefix(line, []byte("data:")); ok {
			emit(bytes.TrimSpace(value))
		}
	})
}

// amazonEvents reads AWS's binary format: lengths, headers, the payload and a checksum.
// The payload is put under the name of its event, as AWS's clients give it.
func amazonEvents(data []byte, emit func([]byte)) []byte {
	const prelude, checksum = 12, 4
	for len(data) >= prelude {
		total := int(binary.BigEndian.Uint32(data))
		headers := int(binary.BigEndian.Uint32(data[4:]))
		if total < prelude+checksum+headers || headers < 0 {
			return nil
		}
		if len(data) < total {
			break
		}
		name := amazonHeader(data[prelude:prelude+headers], ":event-type")
		payload := data[prelude+headers : total-checksum]
		if failed := amazonHeader(data[prelude:prelude+headers], ":exception-type"); failed != "" {
			message, _ := genai.Decode(payload)
			emit([]byte(genai.Encode(object{"error": object{"type": failed, "message": errorMessage(message)}})))
		} else if name != "" && json.Valid(payload) {
			emit([]byte(`{` + genai.Encode(name) + `:` + string(payload) + `}`))
		}
		data = data[total:]
	}
	return data
}

// amazonHeader finds a header with text in it. Those of model responses all have that.
func amazonHeader(data []byte, wanted string) string {
	const isText = 7
	for len(data) > 0 {
		size := int(data[0])
		if len(data) < size+4 || data[size+1] != isText {
			return ""
		}
		name := string(data[1 : size+1])
		length := int(binary.BigEndian.Uint16(data[size+2:]))
		if len(data) < size+4+length {
			return ""
		}
		if name == wanted {
			return string(data[size+4 : size+4+length])
		}
		data = data[size+4+length:]
	}
	return ""
}
