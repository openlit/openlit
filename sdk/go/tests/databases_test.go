package tests

import (
	"context"
	"net"
	"testing"

	"github.com/qdrant/go-client/qdrant"
	"go.opentelemetry.io/otel/codes"
	"google.golang.org/grpc"
	grpccodes "google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/status"

	openlit "github.com/openlit/openlit/sdk/go"
	"github.com/openlit/openlit/sdk/go/vectordb"
)

// points answers as a Qdrant server does.
type points struct {
	qdrant.UnimplementedPointsServer
}

func (points) Upsert(context.Context, *qdrant.UpsertPoints) (*qdrant.PointsOperationResponse, error) {
	return &qdrant.PointsOperationResponse{}, nil
}

func (points) Delete(context.Context, *qdrant.DeletePoints) (*qdrant.PointsOperationResponse, error) {
	return nil, status.Error(grpccodes.NotFound, "no such collection")
}

func (points) Query(context.Context, *qdrant.QueryPoints) (*qdrant.QueryResponse, error) {
	return &qdrant.QueryResponse{Result: []*qdrant.ScoredPoint{{Id: qdrant.NewIDNum(1)}, {Id: qdrant.NewIDNum(2)}}}, nil
}

func (points) QueryBatch(context.Context, *qdrant.QueryBatchPoints) (*qdrant.QueryBatchResponse, error) {
	return &qdrant.QueryBatchResponse{Result: []*qdrant.BatchResult{
		{Result: []*qdrant.ScoredPoint{{}, {}}}, {Result: []*qdrant.ScoredPoint{{}}},
	}}, nil
}

func TestQdrant(t *testing.T) {
	start(t, openlit.Config{CaptureDBParameters: true})
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	check(t, err)
	server := grpc.NewServer()
	qdrant.RegisterPointsServer(server, points{})
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(server.Stop)
	port := listener.Addr().(*net.TCPAddr).Port
	client, err := qdrant.NewClient(&qdrant.Config{
		Host: "127.0.0.1", Port: port, SkipCompatibilityCheck: true,
		GrpcOptions: []grpc.DialOption{vectordb.DialOption(), grpc.WithTransportCredentials(insecure.NewCredentials())},
	})
	check(t, err)
	t.Cleanup(func() { _ = client.Close() })
	ctx := context.Background()

	_, err = client.Upsert(ctx, &qdrant.UpsertPoints{CollectionName: "docs", Points: []*qdrant.PointStruct{{}, {}, {}}})
	check(t, err)
	_, err = client.Query(ctx, &qdrant.QueryPoints{
		CollectionName: "docs", Limit: qdrant.PtrOf(uint64(5)),
		Filter: &qdrant.Filter{Must: []*qdrant.Condition{qdrant.NewMatchInt("tier", 1)}},
	})
	check(t, err)
	_, err = client.QueryBatch(ctx, &qdrant.QueryBatchPoints{CollectionName: "docs", QueryPoints: []*qdrant.QueryPoints{{}, {}}})
	check(t, err)
	if _, err = client.Delete(ctx, &qdrant.DeletePoints{CollectionName: "gone"}); err == nil {
		t.Fatal("no error")
	}

	ended := spans.Ended()
	if len(ended) != 4 {
		t.Fatalf("got %d spans", len(ended))
	}
	expect(t, ended[0], "upsert docs", map[string]any{
		"db.system.name": "qdrant", "db.operation.name": "upsert", "db.collection.name": "docs",
		"db.operation.batch.size": 3.0, "server.address": "127.0.0.1", "server.port": float64(port),
	})
	expect(t, ended[1], "query_points docs", map[string]any{
		"db.response.returned_rows": 2.0, "db.query.parameter.limit": "5",
	})
	if attributes(t, ended[1])["db.query.parameter.filter"] == nil {
		t.Error("the filter is missing")
	}
	expect(t, ended[2], "query_batch_points docs", map[string]any{
		"db.operation.batch.size": 2.0, "db.response.returned_rows": 3.0,
	})
	expect(t, ended[3], "delete gone", map[string]any{"error.type": "NotFound", "db.response.status_code": "NotFound"})
	if ended[3].Status().Code != codes.Error {
		t.Error("the call did not fail")
	}
}
