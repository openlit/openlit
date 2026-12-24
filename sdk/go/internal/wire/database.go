package wire

import (
	"net/http"
	"regexp"
	"strings"
	"sync"

	"github.com/openlit/openlit/sdk/go/internal/genai"
)

// databaseCall describes one method of a database's HTTP API.
type databaseCall struct {
	method, path string
	operation    string
	// batch is the field with several items, and rows where a response has what it found.
	batch string
	rows  []string
}

var qdrantCalls = []databaseCall{
	{"PUT", "", "create_collection", "", nil},
	{"DELETE", "", "delete_collection", "", nil},
	{"PUT", "/points", "upsert", "points", nil},
	{"POST", "/points", "retrieve", "", []string{"result"}},
	{"POST", "/points/delete", "delete", "points", nil},
	{"PUT", "/points/vectors", "update_vectors", "points", nil},
	{"POST", "/points/vectors/delete", "delete_vectors", "points", nil},
	{"POST", "/points/payload", "set_payload", "", nil},
	{"POST", "/points/batch", "batch_update_points", "operations", nil},
	{"POST", "/points/count", "count", "", nil},
	{"POST", "/points/scroll", "scroll", "", []string{"result", "points"}},
	{"POST", "/points/search", "search", "", []string{"result"}},
	{"POST", "/points/query", "query_points", "", []string{"result", "points"}},
	{"POST", "/points/query/batch", "query_batch_points", "searches", []string{"result", "points"}},
	{"POST", "/points/query/groups", "query_points_groups", "", []string{"result", "groups", "hits"}},
	{"POST", "/facet", "facet", "", []string{"result", "hits"}},
}

var chromaCalls = []databaseCall{
	{"POST", "", "create_collection", "", nil},
	{"DELETE", "/*", "delete_collection", "", nil},
	{"POST", "/*/add", "add", "ids", nil},
	{"POST", "/*/update", "update", "ids", nil},
	{"POST", "/*/upsert", "upsert", "ids", nil},
	{"POST", "/*/delete", "delete", "ids", nil},
	{"GET", "/*/count", "count", "", nil},
	{"POST", "/*/get", "get", "", []string{"ids"}},
	{"POST", "/*/query", "query", "query_embeddings", []string{"ids"}},
	{"POST", "/*/search", "search", "searches", []string{"ids"}},
}

var pineconeCalls = []databaseCall{
	{"POST", "/vectors/upsert", "upsert", "vectors", nil},
	{"POST", "/vectors/update", "update", "", nil},
	{"POST", "/vectors/delete", "delete", "ids", nil},
	{"GET", "/vectors/fetch", "fetch", "", []string{"vectors"}},
	{"POST", "/vectors/fetch_by_metadata", "fetch_by_metadata", "", []string{"vectors"}},
	{"POST", "/query", "query", "", []string{"matches"}},
	{"POST", "/records/namespaces/*/upsert", "upsert_records", "", nil},
	{"POST", "/records/namespaces/*/search", "search_records", "", []string{"result", "hits"}},
	{"POST", "/indexes", "create_index", "", nil},
	{"POST", "/indexes/create-for-model", "create_index_for_model", "", nil},
	{"DELETE", "/indexes/*", "delete_index", "", nil},
}

// astraCalls are the commands of Astra DB's Data API, by the names the other SDKs have for
// them. A request holds one of them, and a response what it found, as a list or by itself.
var astraCalls = map[string]string{
	"insertOne": "insert_one", "insertMany": "insert_many", "find": "find", "findOne": "find_one",
	"findAndRerank": "find_and_rerank", "findOneAndReplace": "find_one_and_replace",
	"findOneAndUpdate": "find_one_and_update", "findOneAndDelete": "find_one_and_delete",
	"updateOne": "update_one", "updateMany": "update_many", "deleteOne": "delete_one", "deleteMany": "delete_many",
	"countDocuments": "count_documents", "estimatedDocumentCount": "estimated_document_count",
	"createCollection": "create_collection", "deleteCollection": "drop_collection",
	"createTable": "create_table", "dropTable": "drop_table",
}

func astraCall(call *exchange, keyspace, collection string) {
	for command, operation := range astraCalls {
		given, ok := call.body[command].(object)
		if !ok || !call.from("astra") {
			continue
		}
		call.op = genai.StartQuery(call.Context(), genai.Query{
			System: "astra", Operation: operation, Namespace: keyspace, Collection: or(given["name"], collection),
			Batch:      len(list(given["documents"])),
			Parameters: object{"filter": given["filter"], "limit": get(given, "options", "limit")},
		}, server(call.URL)...)
		call.reader = read(func(op *genai.Operation, response object) {
			data, _ := response["data"].(object)
			if found, many := data["documents"]; many {
				op.SetRows(len(list(found)))
			} else if found, one := data["document"]; one && found != nil {
				op.SetRows(1)
			} else if one {
				op.SetRows(0)
			}
			// Commands that fail are answered with 200.
			if failed := list(response["errors"]); len(failed) > 0 {
				op.Fail(text(first(failed[0], "errorCode")), text(get(failed[0], "message")))
			}
		})
		return
	}
}

// parameters are the fields that say what is looked for.
var parameters = map[string][]string{
	"qdrant":   {"filter", "limit"},
	"chroma":   {"where", "where_document", "n_results", "limit"},
	"pinecone": {"filter", "topK", "query"},
}

var (
	qdrantPath = regexp.MustCompile(`^(?:/.*)?/collections/([^/]+)(/points.*|/facet)?$`)
	astraPath  = regexp.MustCompile(`/api/json/v1/([^/]+)(?:/([^/]+))?$`)
	chromaPath = regexp.MustCompile(`/api/v2/tenants/[^/]+/databases/([^/]+)/collections(?:/([^/]+)(/[a-z]+)?)?$`)
)

// chromaNames are the names of collections by id, learned from responses. Requests only
// have the id.
var chromaNames sync.Map

func databaseRoute(request *http.Request, path string) starter {
	host := request.URL.Hostname()
	if strings.HasSuffix(host, "pinecone.io") {
		return databaseStart("pinecone", pineconeCalls, request.Method, path, genai.PineconeIndex(host), "")
	}
	if found := astraPath.FindStringSubmatch(path); found != nil && request.Method == http.MethodPost {
		return func(call *exchange) { astraCall(call, unescaped(found[1]), unescaped(found[2])) }
	}
	if !strings.Contains(path, "/collections") {
		return nil
	}
	if found := chromaPath.FindStringSubmatch(path); found != nil {
		rest, name := "", ""
		if id := found[2]; id != "" {
			rest, name = "/*"+found[3], unescaped(id)
			if known, ok := chromaNames.Load(id); ok {
				name = known.(string)
			}
		}
		return databaseStart("chroma", chromaCalls, request.Method, rest, name, found[1])
	}
	found := qdrantPath.FindStringSubmatch(path)
	// Many an API has collections. Those with points in them are Qdrant's.
	if found != nil && (found[2] != "" || request.URL.Port() == "6333" || strings.Contains(host, "qdrant")) {
		return databaseStart("qdrant", qdrantCalls, request.Method, found[2], unescaped(found[1]), "")
	}
	return nil
}

func databaseStart(system string, calls []databaseCall, method, path, collection, namespace string) starter {
	for _, known := range calls {
		if known.method != method {
			continue
		}
		piece, ok := matches(known.path, path)
		if !ok {
			continue
		}
		return func(call *exchange) {
			if !call.from(system) {
				return
			}
			query := genai.Query{
				System: system, Operation: known.operation, Collection: collection, Namespace: namespace,
				Batch: len(list(call.body[known.batch])), Parameters: map[string]any{},
			}
			for _, name := range parameters[system] {
				query.Parameters[snakeCase(name)] = call.body[name]
			}
			if query.Collection == "" {
				query.Collection = or(call.body["name"], piece)
			} else if system == "pinecone" {
				query.Namespace = or(call.body["namespace"], piece)
				if query.Namespace == "__default__" {
					query.Namespace = ""
				}
			}
			call.op = genai.StartQuery(call.Context(), query, server(call.URL)...)
			call.reader = read(func(op *genai.Operation, response object) {
				if known.rows != nil {
					op.SetRows(rows(response, known.rows))
				}
				if id, name := text(response["id"]), text(response["name"]); system == "chroma" && id != "" {
					chromaNames.Store(id, name)
				}
			})
		}
	}
	return nil
}

// matches compares a path with a pattern, and gives what its * stands for.
func matches(pattern, path string) (piece string, ok bool) {
	before, after, hasPiece := strings.Cut(pattern, "*")
	if !hasPiece {
		return "", pattern == path
	}
	piece, found := strings.CutPrefix(path, before)
	if !found {
		return "", false
	}
	piece, found = strings.CutSuffix(piece, after)
	return unescaped(piece), found && piece != "" && !strings.Contains(piece, "/")
}

// rows counts what is at a path, adding up lists of lists.
func rows(value any, path []string) int {
	if items := list(value); items != nil {
		total := 0
		for _, item := range items {
			if len(path) > 0 || list(item) != nil {
				total += rows(item, path)
			} else {
				total++
			}
		}
		return total
	}
	if len(path) > 0 {
		return rows(get(value, path[0]), path[1:])
	}
	fields, _ := value.(object)
	return len(fields)
}

var capitals = regexp.MustCompile(`[A-Z]`)

func snakeCase(name string) string {
	return capitals.ReplaceAllStringFunc(name, func(letter string) string { return "_" + strings.ToLower(letter) })
}
