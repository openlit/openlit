package genai

import (
	"context"
	"regexp"

	"go.opentelemetry.io/otel/attribute"
	semconv "go.opentelemetry.io/otel/semconv/v1.41.0"
)

// Query is a call to a database.
type Query struct {
	System, Operation     string
	Collection, Namespace string
	// Batch is how many items a call has. The conventions leave single ones out.
	Batch int
	// Parameters can hold what users said, so they are recorded only when asked for.
	Parameters map[string]any
}

// StartQuery begins a call to a database, following the database conventions.
func StartQuery(ctx context.Context, query Query, attributes ...attribute.KeyValue) *Operation {
	target := query.Collection
	if target == "" {
		target = query.Namespace
	}
	attributes = append(attributes,
		semconv.DBSystemNameKey.String(query.System), semconv.DBOperationName(query.Operation),
		semconv.DBCollectionName(query.Collection), semconv.DBNamespace(query.Namespace),
	)
	if query.Batch > 1 {
		attributes = append(attributes, semconv.DBOperationBatchSize(query.Batch))
	}
	if settings := Current(); settings != nil && settings.CaptureDBParameters {
		for name, value := range query.Parameters {
			if value == nil {
				continue
			}
			said, ok := value.(string)
			if !ok {
				said = Encode(value)
			}
			attributes = append(attributes, attribute.String(DBQueryParameterStem+name, said))
		}
	}
	return Start(ctx, KindDatabase, query.Operation, target, attributes...)
}

// SetRows notes how many things a query found.
func (o *Operation) SetRows(rows int) { o.Set(semconv.DBResponseReturnedRows(rows)) }

// An index's host is <name>-<project>.svc.<region>..., which is all that is known of it.
var pineconeHost = regexp.MustCompile(`^(.+)-[^-.]+\.svc\.`)

// PineconeIndex reads an index's name from its host.
func PineconeIndex(host string) string {
	if found := pineconeHost.FindStringSubmatch(host); found != nil {
		return found[1]
	}
	return ""
}
