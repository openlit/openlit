/**
 * Streaming usage: the provider's real usage on the final chunk must win over
 * the local token estimator in the Together and HuggingFace wrappers.
 */

import { trace } from '@opentelemetry/api';
import TogetherWrapper from '../together/wrapper';
import HuggingFaceWrapper from '../huggingface/wrapper';
import OpenlitConfig from '../../config';
import OpenLitHelper from '../../helpers';
import SemanticConvention from '../../semantic-convention';

jest.mock('../../config');
jest.mock('../../helpers');
jest.mock('../base-wrapper');

async function* chunks() {
  yield { id: 'c1', choices: [{ delta: { content: 'Hello' } }] };
  yield { id: 'c1', choices: [{ delta: { content: ' world' }, finish_reason: 'stop' }] };
  yield {
    id: 'c1',
    choices: [],
    usage: { prompt_tokens: 9, completion_tokens: 12, total_tokens: 21 },
  };
}

const cases: [string, any, string][] = [
  ['Together', TogetherWrapper, 'openaiTokens'],
  ['HuggingFace', HuggingFaceWrapper, 'generalTokens'],
];

describe.each(cases)('%s streaming usage', (_name, Wrapper, estimator) => {
  beforeEach(() => {
    jest.clearAllMocks();
    (OpenlitConfig as any).pricingInfo = {};
    (OpenlitConfig as any).captureMessageContent = true;
    // A local estimator that would disagree with the provider's numbers.
    (OpenLitHelper as any)[estimator] = jest.fn().mockReturnValue(100);
    jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.001);
  });

  it('reports the provider usage from the final chunk, not the estimate', async () => {
    const span = trace.getTracer('t').startSpan('s');
    const args = [{ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true }];
    const gen = Wrapper._chatCompletionGenerator({
      args,
      genAIEndpoint: 'chat',
      response: chunks(),
      span,
    });
    for await (const _ of gen) {
      // drain
    }
    expect(OpenLitHelper.getChatModelCost).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      9,
      12
    );
  });
});

describe('Together streaming response model', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (OpenlitConfig as any).pricingInfo = {};
    jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.001);
  });

  it('takes the response model from the streamed chunks', async () => {
    const span = trace.getTracer('t').startSpan('s');
    const setAttributeSpy = jest.spyOn(span, 'setAttribute');
    const args = [{ model: 'alias', messages: [{ role: 'user', content: 'hi' }], stream: true }];
    async function* modelChunks() {
      yield { id: 'c1', model: 'served-model', choices: [{ delta: { content: 'Hello' } }] };
      yield { id: 'c1', model: 'served-model', choices: [{ delta: {}, finish_reason: 'stop' }] };
    }
    const gen = TogetherWrapper._chatCompletionGenerator({
      args,
      genAIEndpoint: 'chat',
      response: modelChunks(),
      span,
    });
    const seen: any[] = [];
    for await (const chunk of gen) {
      seen.push(chunk);
    }
    expect(seen).toHaveLength(2);
    expect(setAttributeSpy).toHaveBeenCalledWith(
      SemanticConvention.GEN_AI_RESPONSE_MODEL,
      'served-model'
    );
  });

  it('keeps the model from a later chunk when the first chunk model is empty', async () => {
    const span = trace.getTracer('t').startSpan('s');
    const setAttributeSpy = jest.spyOn(span, 'setAttribute');
    const args = [{ model: 'alias', messages: [{ role: 'user', content: 'hi' }], stream: true }];
    async function* lateModelChunks() {
      yield { id: 'c1', model: '', choices: [{ delta: { content: 'Hello' } }] };
      yield { id: 'c1', model: 'served-model', choices: [{ delta: {}, finish_reason: 'stop' }] };
    }
    const gen = TogetherWrapper._chatCompletionGenerator({
      args,
      genAIEndpoint: 'chat',
      response: lateModelChunks(),
      span,
    });
    const seen: any[] = [];
    for await (const chunk of gen) {
      seen.push(chunk);
    }
    expect(seen).toHaveLength(2);
    expect(setAttributeSpy).toHaveBeenCalledWith(
      SemanticConvention.GEN_AI_RESPONSE_MODEL,
      'served-model'
    );
  });

  it('keeps the served model when a later chunk omits the model', async () => {
    const span = trace.getTracer('t').startSpan('s');
    const setAttributeSpy = jest.spyOn(span, 'setAttribute');
    const args = [{ model: 'alias', messages: [{ role: 'user', content: 'hi' }], stream: true }];
    async function* omittingChunks() {
      yield { id: 'c1', model: 'served-model', choices: [{ delta: { content: 'Hello' } }] };
      yield { id: 'c1', model: '', choices: [{ delta: { content: '!' } }] };
      yield { id: 'c1', choices: [{ delta: {}, finish_reason: 'stop' }] };
    }
    const gen = TogetherWrapper._chatCompletionGenerator({
      args,
      genAIEndpoint: 'chat',
      response: omittingChunks(),
      span,
    });
    for await (const chunk of gen) {
      expect(chunk).toBeDefined();
    }
    expect(setAttributeSpy).toHaveBeenCalledWith(
      SemanticConvention.GEN_AI_RESPONSE_MODEL,
      'served-model'
    );
  });

  it('keeps the request model when no chunk reports a model', async () => {
    const span = trace.getTracer('t').startSpan('s');
    const setAttributeSpy = jest.spyOn(span, 'setAttribute');
    const args = [{ model: 'alias', messages: [{ role: 'user', content: 'hi' }], stream: true }];
    async function* silentChunks() {
      yield { id: 'c1', choices: [{ delta: { content: 'Hello' } }] };
      yield { id: 'c1', choices: [{ delta: {}, finish_reason: 'stop' }] };
    }
    const gen = TogetherWrapper._chatCompletionGenerator({
      args,
      genAIEndpoint: 'chat',
      response: silentChunks(),
      span,
    });
    for await (const chunk of gen) {
      expect(chunk).toBeDefined();
    }
    expect(setAttributeSpy).toHaveBeenCalledWith(SemanticConvention.GEN_AI_RESPONSE_MODEL, 'alias');
  });
});
