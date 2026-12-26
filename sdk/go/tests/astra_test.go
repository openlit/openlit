package tests

import (
	"context"
	"testing"

	"github.com/datastax/astra-db-go/v2/astra"
	"github.com/datastax/astra-db-go/v2/astra/filter"
	"github.com/datastax/astra-db-go/v2/astra/options"

	openlit "github.com/openlit/openlit/sdk/go"
)

func TestAstra(t *testing.T) {
	start(t, openlit.Config{})
	database := astra.NewClient().Database("https://abc-us-east1.apps.astra.datastax.com", options.API().SetToken("test").
		SetHTTPClient(answering("application/json", `{"data":{"document":{"_id":"a"}}}`)))
	var found map[string]any
	err := database.Collection("docs").FindOne(context.Background(), filter.F{"_id": "a"}).Decode(&found)
	check(t, err)
	expect(t, only(t), "find_one docs", map[string]any{
		"db.system.name": "astra", "db.namespace": "default_keyspace", "db.response.returned_rows": 1.0,
	})
}
