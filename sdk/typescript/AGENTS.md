# TypeScript SDK instructions

These instructions supplement the repository-root `AGENTS.md`.

- Read the applicable GenAI instrumentation guide in `../../agent-guides/`
  before changing provider or framework instrumentation.
- Validate with `npm run lint`, `npm run build`, and `npm test`. The libraries the
  tests use have their own install: run `npm ci` in `tests` as well.
- Keep `package.json` and `package-lock.json` consistent; releases own version
  mutation.
- Prefer an upstream OpenTelemetry instrumentation. Write our own only for what
  it lacks, on top of `src/integration.ts`, and add it to `src/registry.ts`.
- Prices, redaction patterns and test cases are shared with the Python SDK. See
  [`../shared/README.md`](../shared/README.md).

## Updating OpenTelemetry

Dependabot opens one pull request for all `@opentelemetry/*` packages. By hand:

1. Run `npx npm-check-updates -u "@opentelemetry/*"` and `npm install`.
2. Run the tests. `tests/upstream.test.mjs` names what moved.
3. Go through `src/upstream.ts` and `src/openai-compatible.ts`, the only modules that
   use private parts of the packages. They hold what the conventions have and the
   packages do not yet: delete what the new version has. The same goes for the names
   in `src/semconv.ts` that the packages do not have yet.
4. Look for new upstream instrumentations. To move to one, point the entry in
   `src/registry.ts` at it and delete ours. Keep its tests: they must still pass.
