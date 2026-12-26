# TypeScript SDK framework instrumentation guide

Adds to [`js-sdk-genai-instrumentation.md`](js-sdk-genai-instrumentation.md) what is
different for agent frameworks.

## Spans

| Span | When |
| --- | --- |
| `invoke_workflow` | A run that coordinates several agents or steps |
| `invoke_agent` | One agent answers. `INTERNAL` in the app's process, `CLIENT` for a hosted agent |
| `execute_tool` | A tool runs |
| `chat` | Only if nothing else records the model call |

- Leave model calls to the provider's instrumentation. If the framework has its own
  client, record them in the framework.
- Tokens and cost belong on the model call. Put them on the agent only if the framework
  reports them and no model call is recorded.
- Model settings do not belong on an `INTERNAL` agent span.

## One trace

Everything an agent does must be under its span, also across callbacks and events.
Keep the span's context active while the framework runs. If the framework tracks its
runs itself, look up the parent by its run id. `followContext` in `src/upstream.ts` is
for frameworks that create spans without making them active.

Test it: the tool and the model call must have the agent's span as an ancestor.

## Sessions

Record `gen_ai.conversation.id` only from an id that the framework or the app has, such
as a thread id. Never create one. The conventions do not allow it.

## Expected errors

Some frameworks use errors to pause or to hand over, such as an interrupt in LangGraph.
Tell these apart with `isExpected`, so that they do not count as failures.
