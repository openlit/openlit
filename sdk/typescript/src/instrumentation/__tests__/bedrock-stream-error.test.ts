import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { SpanStatusCode } from '@opentelemetry/api';
import BedrockWrapper from '../bedrock/wrapper';
import OpenlitConfig from '../../config';
import BaseWrapper from '../base-wrapper';

class ModelStreamErrorException extends Error {}

const textEvent = (text: string) => ({
  contentBlockDelta: { contentBlockIndex: 0, delta: { text } },
});

describe('BedrockWrapper ConverseStream with a real tracer', () => {
  let exporter: InMemorySpanExporter;
  let tracer: any;
  let metricsSpy: jest.SpyInstance;
  let endCalls: number;

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    const realTracer = provider.getTracer('bedrock-stream-error-test');
    endCalls = 0;
    tracer = {
      startSpan: (...args: any[]) => {
        const span = (realTracer.startSpan as any)(...args);
        const end = span.end.bind(span);
        span.end = (...endArgs: any[]) => {
          endCalls += 1;
          return end(...endArgs);
        };
        return span;
      },
    };
    (OpenlitConfig as any).applicationName = 'app';
    (OpenlitConfig as any).environment = 'env';
    (OpenlitConfig as any).pricingInfo = {};
    (OpenlitConfig as any).disableEvents = true;
    metricsSpy = jest.spyOn(BaseWrapper, 'recordMetrics').mockImplementation(() => {});
  });

  afterEach(() => {
    metricsSpy.mockRestore();
  });

  const invoke = async (stream: AsyncIterable<any>) => {
    const originalMethod = jest.fn().mockResolvedValue({ stream, $metadata: { requestId: 'r' } });
    return BedrockWrapper._handleConverseStreamCommand(tracer, originalMethod, {}, [
      { input: { modelId: 'anthropic.claude-3-haiku', messages: [{ role: 'user', content: [{ text: 'hi' }] }] } },
    ]);
  };

  it('ends the span with ERROR status and error details when the stream fails', async () => {
    const failure = new ModelStreamErrorException('boom');
    const response = await invoke(
      (async function* () {
        yield textEvent('partial');
        throw failure;
      })()
    );

    const seen: any[] = [];
    let caught: any;
    try {
      for await (const event of response.stream) seen.push(event);
    } catch (e) {
      caught = e;
    }

    expect(caught).toBe(failure);
    expect(seen).toHaveLength(1);

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(endCalls).toBe(1);
    const span = spans[0];
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.attributes['error.type']).toBe('ModelStreamErrorException');
    expect(span.events.filter((e) => e.name === 'exception')).toHaveLength(1);
    expect(metricsSpy).toHaveBeenCalledTimes(1);
    expect(metricsSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ errorType: 'ModelStreamErrorException' })
    );
  });

  it('still ends the span with OK status when the stream succeeds', async () => {
    const response = await invoke(
      (async function* () {
        yield textEvent('hello');
        yield { messageStop: { stopReason: 'end_turn' } };
        yield { metadata: { usage: { inputTokens: 3, outputTokens: 4 } } };
      })()
    );

    for await (const _ of response.stream) {
      void _;
    }

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(endCalls).toBe(1);
    expect(spans[0].status.code).toBe(SpanStatusCode.OK);
    expect(spans[0].events.filter((e) => e.name === 'exception')).toHaveLength(0);
    expect(metricsSpy).toHaveBeenCalledTimes(1);
    expect((metricsSpy.mock.calls[0][1] as any).errorType).toBeUndefined();
  });

  it('ends the span once when the consumer stops early', async () => {
    const response = await invoke(
      (async function* () {
        yield textEvent('first');
        yield textEvent('second');
      })()
    );

    for await (const _ of response.stream) {
      void _;
      break;
    }

    expect(exporter.getFinishedSpans()).toHaveLength(1);
    expect(endCalls).toBe(1);
  });
});
