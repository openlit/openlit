/** OpenAI Agents: OpenTelemetry's instrumentation, in one trace with what it calls. */
import { SpanKind, type Context, type Span, type Tracer } from '@opentelemetry/api';
import { OpenAIAgentsInstrumentation } from '@opentelemetry/instrumentation-openai-agents';
import { text } from '../chat';
import { defined } from '../operation';
import {
  ATTR_GEN_AI_AGENT_NAME,
  ATTR_GEN_AI_CONVERSATION_ID,
  ATTR_GEN_AI_OPERATION_NAME,
} from '../semconv';
import { followContext } from '../upstream';

/** Where the library keeps its own current span and trace. */
const STORAGE = Symbol.for('openai.agents.core.asyncLocalStorage');
/** What the library calls a run that the app gave no name. */
const UNNAMED = 'Agent workflow';

interface Trace {
  name?: unknown;
  groupId?: unknown;
}

/** What the instrumentation keeps private. `tests/upstream.test.mjs` checks these. */
interface Internals {
  _getProcessor(): Processor;
  _processor?: Processor;
}
interface Processor {
  _getTracer: () => Tracer;
  _spanRecordsById: Map<string, { context: Context }>;
  _traceRecordsById: Map<string, { context: Context }>;
  onTraceStart(trace: Trace): Promise<void>;
}

export default class Instrumentation extends OpenAIAgentsInstrumentation {
  constructor(config: object = {}) {
    super({ ...config, captureMessageContent: true });
    this.describeRuns((this as unknown as Internals)._getProcessor());
    followContext(() => this.currentContext());
  }

  /**
   * A run is a workflow, in which agents hand over to each other. The instrumentation only
   * gives its span a name of its own.
   */
  private describeRuns(processor: Processor): void {
    const { onTraceStart, _getTracer: getTracer } = processor;
    let starting: Trace | undefined;
    processor.onTraceStart = function (trace) {
      starting = trace;
      try {
        return onTraceStart.call(this, trace);
      } finally {
        starting = undefined;
      }
    };
    processor._getTracer = () => {
      const tracer = getTracer();
      if (!starting) return tracer;
      const forRun: Tracer = Object.create(tracer);
      forRun.startSpan = startRun(tracer, starting);
      return forRun;
    };
  }

  private currentContext(): Context | undefined {
    const { _processor: processor } = this as unknown as Internals;
    const current = processor && (globalThis as any)[STORAGE]?.getStore();
    if (!current) return undefined;
    // The library makes a span current just before it tells the instrumentation.
    const record =
      processor._spanRecordsById.get(current.span?.spanId) ??
      processor._spanRecordsById.get(current.span?.parentId) ??
      processor._traceRecordsById.get(current.trace?.traceId);
    return record?.context;
  }
}

/** Starts the span of a run, whatever the instrumentation wants to call it. */
function startRun(tracer: Tracer, { name, groupId }: Trace): Tracer['startSpan'] {
  const workflow = name === UNNAMED ? undefined : text(name);
  return (_name, options, ctx): Span =>
    tracer.startSpan(
      workflow ? `invoke_workflow ${workflow}` : 'invoke_workflow',
      {
        ...options,
        kind: SpanKind.INTERNAL,
        attributes: defined({
          [ATTR_GEN_AI_OPERATION_NAME]: 'invoke_workflow',
          [ATTR_GEN_AI_AGENT_NAME]: workflow,
          [ATTR_GEN_AI_CONVERSATION_ID]: text(groupId),
        }),
      },
      ctx
    );
}
