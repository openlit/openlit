# Go SDK instructions

These instructions supplement the repository-root `AGENTS.md`.

- What a span or metric holds is decided in `internal/genai` only. `internal/wire`
  recognises requests and translates each API into it. `vectordb` and `openlitmcp` do the
  same for gRPC databases and MCP. Do not set `gen_ai.*` attributes by hand elsewhere when
  `genai` has a function or field for them.
- Take names from `go.opentelemetry.io/otel/semconv/v1.41.0`, the last version with the
  GenAI ones. Names it lacks are in `internal/genai/names.go`.
- Do not depend on a provider's client. Tests with the real clients are in `tests/`, a
  module of its own.
- To add a provider: add its host to `providers` in `internal/wire/route.go`. If its API is
  not one that is there already, add a path and a file that translates it.
- All SDKs must give the same output for the cases in `sdk/shared`. After a change to
  `redaction.json` or the prices, run `./sdk/shared/sync.sh`.
- Validate with `go vet ./... && go test -race ./...`, here and in `tests/`.
- `version.go` is changed by the release workflow only.
