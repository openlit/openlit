# TypeScript SDK instrumentation guide

How `sdk/typescript` records libraries. Read
[`js-sdk-genai-framework-instrumentation.md`](js-sdk-genai-framework-instrumentation.md)
as well for agents and frameworks.

## Choose where the telemetry comes from

In this order:

1. **The library itself**, if it has OpenTelemetry built in. Turn it on in
   `src/native.ts`, and fill in only what it leaves out.
2. **An upstream instrumentation** (`@opentelemetry/instrumentation-*`), if it records
   tokens and content. Add it to `src/registry.ts` with `upstream()`.
3. **Ours**, in `src/instrumentation/<name>.ts`, added with `ours()`.

Never record a call twice. One model call is one span with one set of metrics, also
when a framework makes it.

## Write one of ours

An integration is a list of patches: which method, how to start the span, and what to
read from the result. `src/integration.ts` does the rest, for promises, streams, errors
and metrics.

```typescript
export default defineIntegration('groq', [
  {
    name: 'groq-sdk',
    patches: [
      chatPatch('Groq.Chat.Completions.prototype', 'create', 'groq'),
      embeddingsPatch('Groq.Embeddings.prototype', 'create', 'groq'),
    ],
  },
]);
```

Use what is there before writing something new:

| Module | For |
| --- | --- |
| `chat.ts` | Chat and embeddings, in OpenAI's shape and close to it |
| `media.ts` | Speech, transcripts, images and other output |
| `agents.ts` | Agents, tools and workflows |
| `database.ts`, `memory.ts`, `data.ts` | Vector databases, memory and web data |
| `operation.ts` | Anything `@opentelemetry/genai-util` has no type for |

Rules:

- Do not add the library to `dependencies`. Read its objects as `any`, and expect
  fields to be missing.
- Set only attributes that the
  [GenAI conventions](https://github.com/open-telemetry/semantic-conventions-genai)
  have. Import names from `src/semconv.ts`. A name of our own goes in
  `sdk/shared/names.json` too, and needs a good reason.
- Leave out what is not known. No `null`, no `0` for a missing price, no made-up session.
- Always pass content on. The processor removes, shortens or redacts it.
- Cost and `openlit.agent.version_hash` are added by the processor. Do not set them.
- Patch prototypes. If a library keeps a class to itself, patch the object with
  `returns` or `call.patch`.
- Hook as few files as possible. Each one makes the app start later.

## Test

Tests in `tests/libraries` call the real library against a local server and need no
credentials. Add the library to `tests/package.json`, not to the SDK's own. Cover a
normal answer, a stream, a tool call and an error, and check that there is one span.

Add an import of it to `esm.test.mjs` if it ships ES modules.
