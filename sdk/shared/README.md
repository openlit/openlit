# Shared by the SDKs

What the Python, TypeScript and Go SDKs have in common, so that a change is made once.

| File | What it is |
| --- | --- |
| `redaction.json` | The secrets and personal data `redact_content` hides |
| `tokens.json` | How to estimate tokens where a provider gives no count |
| `names.json` | The attributes OpenLIT adds to the OpenTelemetry conventions |
| `libraries.json` | The libraries each SDK records, and why some are not in all |
| `cases/` | Inputs and the exact output every SDK must give for them |

Model prices are in [`assets/pricing.json`](../../assets/pricing.json), which every
SDK also downloads while it runs.

`tokens.json` has kinds of characters, and what one of each weighs for a group of models.
The first group whose `match` fits the model is used. The weights were fitted to the
tokenizers of OpenAI (`o200k_base`) and Anthropic (its token counting endpoint) on code,
JSON and text in 23 languages.

After changing `redaction.json`, `tokens.json` or the prices, run `./sdk/shared/sync.sh`. The test
suites fail when a copy is out of date or an SDK stops matching the cases.

`cases/clients.json` holds whole calls: a request, the provider's answer, and the span
every SDK must make of them, with the real client in between. When a new version of an
OpenTelemetry package changes one, decide what is right by the conventions, then change
the case and correct the SDK that differs (`_upstream.py`, `src/openai-compatible.ts` or `internal/wire`).

Some things differ on purpose. `error.type` is the provider's own code, such as
`model_not_found`. Where it gives none, Python and TypeScript have the name of the error
and Go the status of the response. Database clients have a few operations that only one
language offers. The Go SDK records HTTP requests, so each retry of a client is a span.

Write regular expressions so that Python, JavaScript and Go (with `regexp2`) read them the same way:
no inline flags, no `\A` or `\Z`, and no named groups. `needles` lists fixed text of
which one piece has to be present (in any case) for the expression to be tried at
all. Leave it out if there is none.
