// Package vectordb records vector databases that are called over gRPC: Qdrant, Pinecone
// and Milvus. Give their clients its interceptor:
//
//	client, err := qdrant.NewClient(&qdrant.Config{
//		GrpcOptions: []grpc.DialOption{vectordb.DialOption()},
//	})
//
// Databases called over HTTP are recorded by openlit.HTTPClient.
package vectordb

import (
	"context"
	"net/url"
	"strconv"
	"strings"

	"go.opentelemetry.io/otel/attribute"
	semconv "go.opentelemetry.io/otel/semconv/v1.41.0"
	"google.golang.org/grpc"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"

	"github.com/openlit/openlit/sdk/go/internal/genai"
)

// method describes one method. Batch is where a request has its items, and rows where a
// response has what it found, as paths of field names.
type method struct{ system, operation, batch, rows string }

// Messages are read by the names of their fields, so none of the clients is needed here.
var methods = map[string]method{
	"/qdrant.Collections/Create":       {"qdrant", "create_collection", "", ""},
	"/qdrant.Collections/Delete":       {"qdrant", "delete_collection", "", ""},
	"/qdrant.Points/Upsert":            {"qdrant", "upsert", "points", ""},
	"/qdrant.Points/Delete":            {"qdrant", "delete", "points.points.ids", ""},
	"/qdrant.Points/Get":               {"qdrant", "retrieve", "", "result"},
	"/qdrant.Points/UpdateVectors":     {"qdrant", "update_vectors", "points", ""},
	"/qdrant.Points/DeleteVectors":     {"qdrant", "delete_vectors", "points_selector.points.ids", ""},
	"/qdrant.Points/SetPayload":        {"qdrant", "set_payload", "", ""},
	"/qdrant.Points/UpdateBatch":       {"qdrant", "batch_update_points", "operations", ""},
	"/qdrant.Points/Count":             {"qdrant", "count", "", ""},
	"/qdrant.Points/Scroll":            {"qdrant", "scroll", "", "result"},
	"/qdrant.Points/Search":            {"qdrant", "search", "", "result"},
	"/qdrant.Points/Query":             {"qdrant", "query_points", "", "result"},
	"/qdrant.Points/QueryBatch":        {"qdrant", "query_batch_points", "query_points", "result.result"},
	"/qdrant.Points/QueryGroups":       {"qdrant", "query_points_groups", "", "result.groups.hits"},
	"/qdrant.Points/Facet":             {"qdrant", "facet", "", "hits"},
	"/VectorService/Upsert":            {"pinecone", "upsert", "vectors", ""},
	"/VectorService/Update":            {"pinecone", "update", "", ""},
	"/VectorService/Delete":            {"pinecone", "delete", "ids", ""},
	"/VectorService/Fetch":             {"pinecone", "fetch", "", "vectors"},
	"/VectorService/FetchByMetadata":   {"pinecone", "fetch_by_metadata", "", "vectors"},
	"/VectorService/Query":             {"pinecone", "query", "", "matches"},
	milvusService + "CreateCollection": {"milvus", "create_collection", "", ""},
	milvusService + "DropCollection":   {"milvus", "drop_collection", "", ""},
	milvusService + "Insert":           {"milvus", "insert", "num_rows", ""},
	milvusService + "Upsert":           {"milvus", "upsert", "num_rows", ""},
	milvusService + "Delete":           {"milvus", "delete", "", ""},
	milvusService + "Query":            {"milvus", "query", "", ""},
	milvusService + "Search":           {"milvus", "search", "", "results.topks"},
	milvusService + "HybridSearch":     {"milvus", "hybrid_search", "", "results.topks"},
}

const milvusService = "/milvus.proto.milvus.MilvusService/"

// parameters say what is looked for, by the names they are recorded with.
var parameters = map[string]string{"filter": "filter", "limit": "limit", "top_k": "top_k", "expr": "filter", "dsl": "filter"}

// DialOption gives UnaryClientInterceptor as an option for a connection.
func DialOption() grpc.DialOption { return grpc.WithChainUnaryInterceptor(UnaryClientInterceptor()) }

// UnaryClientInterceptor records calls to the databases it knows, and leaves others alone.
func UnaryClientInterceptor() grpc.UnaryClientInterceptor {
	return func(
		ctx context.Context, name string, request, reply any, connection *grpc.ClientConn,
		invoke grpc.UnaryInvoker, options ...grpc.CallOption,
	) error {
		known, ok := methods[name]
		settings := genai.Current()
		if !ok || settings == nil || settings.Skip[known.system] {
			return invoke(ctx, name, request, reply, connection, options...)
		}
		op := start(ctx, known, request, connection)
		if op != nil {
			ctx = op.Context()
		}
		err := invoke(ctx, name, request, reply, connection, options...)
		finish(op, known, reply, err)
		return err
	}
}

func start(ctx context.Context, known method, request any, connection *grpc.ClientConn) (op *genai.Operation) {
	defer genai.Guard()
	query := genai.Query{System: known.system, Operation: known.operation, Parameters: map[string]any{}}
	if message, ok := request.(proto.Message); ok {
		fields := message.ProtoReflect()
		query.Collection = text(fields, "collection_name")
		query.Namespace = text(fields, "namespace")
		if query.Namespace == "" {
			query.Namespace = text(fields, "db_name")
		}
		if query.Namespace == "__default__" {
			query.Namespace = ""
		}
		if known.batch != "" {
			query.Batch = count(protoreflect.ValueOfMessage(fields), strings.Split(known.batch, "."))
		}
		if genai.Current().CaptureDBParameters {
			for field, name := range parameters {
				if value := parameter(fields, field); value != nil {
					query.Parameters[name] = value
				}
			}
		}
	}
	address := server(connection)
	if host := address.Hostname(); query.Collection == "" && known.system == "pinecone" {
		query.Collection = genai.PineconeIndex(host)
	}
	var attributes []attribute.KeyValue
	if address.Hostname() != "" {
		attributes = append(attributes, semconv.ServerAddress(address.Hostname()))
		if port, err := strconv.Atoi(address.Port()); err == nil {
			attributes = append(attributes, semconv.ServerPort(port))
		}
	}
	return genai.StartQuery(ctx, query, attributes...)
}

func finish(op *genai.Operation, known method, reply any, err error) {
	if err != nil {
		code := status.Code(err)
		op.Set(semconv.DBResponseStatusCode(code.String()))
		op.End(genai.Failure{Type: code.String(), Message: err.Error()})
		return
	}
	defer op.End(nil)
	defer genai.Guard()
	if message, ok := reply.(proto.Message); ok && op != nil && known.rows != "" {
		op.SetRows(count(protoreflect.ValueOfMessage(message.ProtoReflect()), strings.Split(known.rows, ".")))
	}
}

// server reads the address of a connection, such as dns:///localhost:6334.
func server(connection *grpc.ClientConn) *url.URL {
	target := connection.Target()
	if index := strings.LastIndex(target, "/"); index >= 0 {
		target = target[index+1:]
	}
	if address, err := url.Parse("grpc://" + target); err == nil {
		return address
	}
	return &url.URL{}
}

func field(message protoreflect.Message, name string) (protoreflect.FieldDescriptor, bool) {
	descriptor := message.Descriptor().Fields().ByName(protoreflect.Name(name))
	return descriptor, descriptor != nil && message.Has(descriptor)
}

func text(message protoreflect.Message, name string) string {
	if descriptor, ok := field(message, name); ok && descriptor.Kind() == protoreflect.StringKind && !descriptor.IsList() {
		return message.Get(descriptor).String()
	}
	return ""
}

func parameter(message protoreflect.Message, name string) any {
	descriptor, ok := field(message, name)
	if !ok || descriptor.IsList() || descriptor.IsMap() {
		return nil
	}
	value := message.Get(descriptor)
	if descriptor.Kind() != protoreflect.MessageKind {
		return value.Interface()
	}
	encoded, err := protojson.Marshal(value.Message().Interface())
	if err != nil {
		return nil
	}
	decoded, _ := genai.Decode(encoded)
	return decoded
}

// count follows a path to a list, a map or a number, adding up what is beneath lists.
func count(value protoreflect.Value, path []string) int {
	message, ok := value.Interface().(protoreflect.Message)
	if !ok {
		return 1
	}
	if len(path) == 0 {
		return 1
	}
	descriptor, ok := field(message, path[0])
	if !ok {
		return 0
	}
	found := message.Get(descriptor)
	switch {
	case descriptor.IsMap():
		return found.Map().Len()
	case descriptor.IsList():
		total := 0
		for index := range found.List().Len() {
			total += number(found.List().Get(index), path[1:])
		}
		return total
	}
	return number(found, path[1:])
}

func number(value protoreflect.Value, path []string) int {
	switch value := value.Interface().(type) {
	case uint32:
		return int(value)
	case int64:
		return int(value)
	}
	return count(value, path)
}
