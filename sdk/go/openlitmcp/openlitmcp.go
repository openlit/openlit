// Package openlitmcp records MCP clients and servers made with the official Go SDK:
//
//	client := mcp.NewClient(&mcp.Implementation{Name: "app"}, nil)
//	openlitmcp.Instrument(client)
//
// The trace goes along with each request, which joins the client and the server in one.
package openlitmcp

import (
	"context"
	"errors"
	"maps"
	"reflect"
	"strconv"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/jsonrpc"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/propagation"
	semconv "go.opentelemetry.io/otel/semconv/v1.41.0"

	"github.com/openlit/openlit/sdk/go/internal/genai"
	"github.com/openlit/openlit/sdk/go/internal/wire"
)

// Peer is an *mcp.Client or an *mcp.Server.
type Peer interface {
	AddSendingMiddleware(...mcp.Middleware)
	AddReceivingMiddleware(...mcp.Middleware)
}

// Instrument records the requests that a client or server sends and answers.
func Instrument(peer Peer) {
	peer.AddSendingMiddleware(send)
	peer.AddReceivingMiddleware(receive)
}

func isNotification(method string) bool { return strings.HasPrefix(method, "notifications/") }

func send(next mcp.MethodHandler) mcp.MethodHandler {
	return func(ctx context.Context, method string, request mcp.Request) (mcp.Result, error) {
		if isNotification(method) {
			return next(ctx, method, request)
		}
		op := start(ctx, genai.KindMCPClient, method, request)
		if op == nil {
			return next(ctx, method, request)
		}
		result, err := next(op.Context(), method, withTrace(op.Context(), request))
		finish(op, result, err)
		return result, err
	}
}

func receive(next mcp.MethodHandler) mcp.MethodHandler {
	return func(ctx context.Context, method string, request mcp.Request) (mcp.Result, error) {
		if isNotification(method) {
			return next(ctx, method, request)
		}
		carrier := propagation.MapCarrier{}
		for key, value := range meta(request) {
			if text, ok := value.(string); ok {
				carrier[key] = text
			}
		}
		if carrier["traceparent"] != "" {
			ctx = otel.GetTextMapPropagator().Extract(ctx, carrier)
		}
		op := start(ctx, genai.KindMCPServer, method, request)
		if op == nil {
			return next(ctx, method, request)
		}
		result, err := next(op.Context(), method, request)
		finish(op, result, err)
		return result, err
	}
}

func start(ctx context.Context, kind genai.Kind, method string, request mcp.Request) (op *genai.Operation) {
	defer genai.Guard()
	attributes := []attribute.KeyValue{semconv.McpMethodNameKey.String(method)}
	if id := request.GetID(); id.IsValid() {
		attributes = append(attributes, genai.JSONRPCRequestID.String(genai.AsText(id.Raw())))
	}
	switch session := request.GetSession().(type) {
	case *mcp.ClientSession:
		attributes = append(attributes, semconv.McpSessionID(session.ID()))
		if known := session.InitializeResult(); known != nil {
			attributes = append(attributes, semconv.McpProtocolVersion(known.ProtocolVersion))
		}
	case *mcp.ServerSession:
		attributes = append(attributes, semconv.McpSessionID(session.ID()))
		if known := session.InitializeParams(); known != nil {
			attributes = append(attributes, semconv.McpProtocolVersion(known.ProtocolVersion))
		}
	}
	target := ""
	tool := func(name string, arguments any) {
		target = name
		attributes = append(attributes, semconv.GenAIOperationNameKey.String(genai.ExecuteTool), semconv.GenAIToolName(name))
		if arguments != nil {
			attributes = append(attributes, semconv.GenAIToolCallArgumentsKey.String(genai.Encode(arguments)))
		}
	}
	switch params := request.GetParams().(type) {
	case *mcp.CallToolParams:
		tool(params.Name, params.Arguments)
	case *mcp.CallToolParamsRaw:
		if params.Arguments == nil {
			tool(params.Name, nil)
		} else {
			tool(params.Name, params.Arguments)
		}
	case *mcp.GetPromptParams:
		target = params.Name
		attributes = append(attributes, semconv.GenAIPromptName(params.Name))
	case *mcp.ReadResourceParams:
		attributes = append(attributes, semconv.McpResourceURI(params.URI))
	case *mcp.SubscribeParams:
		attributes = append(attributes, semconv.McpResourceURI(params.URI))
	case *mcp.UnsubscribeParams:
		attributes = append(attributes, semconv.McpResourceURI(params.URI))
	}
	return genai.Start(ctx, kind, method, target, attributes...)
}

// callersMistakes are codes for requests that no server could answer. The conventions do
// not count those as errors of the server.
var callersMistakes = map[int64]bool{-32700: true, -32600: true, -32601: true, -32602: true, -32002: true}

func finish(op *genai.Operation, result mcp.Result, err error) {
	var failed *jsonrpc.Error
	if errors.As(err, &failed) {
		code := strconv.FormatInt(failed.Code, 10)
		op.Set(genai.RPCStatusCode.String(code))
		err = genai.Failure{Type: code, Message: failed.Message}
		if op.Kind() == genai.KindMCPServer && callersMistakes[failed.Code] {
			err = nil
		}
	}
	defer func() { op.End(err) }()
	defer genai.Guard()
	answer, ok := result.(*mcp.CallToolResult)
	if !ok || answer == nil {
		return
	}
	content, _ := genai.Decode([]byte(genai.Encode(answer.Content)))
	op.SetToolResult(genai.ToolResultOf(wire.ContentParts(content), answer.StructuredContent))
	if answer.IsError {
		op.Fail("_OTHER", "")
	}
}

func meta(request mcp.Request) map[string]any {
	if params := request.GetParams(); params != nil && !reflect.ValueOf(params).IsNil() {
		return params.GetMeta()
	}
	return nil
}

// withTrace gives a request with the trace in it. The app may use the parameters again,
// so they are copied. Their type is one of many, and so are requests.
func withTrace(ctx context.Context, request mcp.Request) (sent mcp.Request) {
	defer func() {
		if recover() != nil {
			sent = request
		}
	}()
	carrier := propagation.MapCarrier{}
	otel.GetTextMapPropagator().Inject(ctx, carrier)
	params := request.GetParams()
	if len(carrier) == 0 || params == nil || reflect.ValueOf(params).IsNil() {
		return request
	}
	extended := maps.Clone(params.GetMeta())
	if extended == nil {
		extended = map[string]any{}
	}
	for key, value := range carrier {
		extended[key] = value
	}
	copied := clone(request)
	field := reflect.ValueOf(copied).Elem().FieldByName("Params")
	field.Set(reflect.ValueOf(clone(params)))
	copied.GetParams().SetMeta(extended)
	return copied
}

// clone copies what a pointer points at.
func clone[T any](pointer T) T {
	original := reflect.ValueOf(pointer)
	copied := reflect.New(original.Type().Elem())
	copied.Elem().Set(original.Elem())
	return copied.Interface().(T)
}
