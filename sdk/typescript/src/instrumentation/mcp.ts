/**
 * MCP: requests, on the client and on the server.
 *
 * Both sides extend one protocol class, so both can send and answer. The trace goes
 * along in `_meta`, which joins the client and the server in one trace.
 */
import { context, propagation, SpanKind, type Attributes, type Context } from '@opentelemetry/api';
import { number, text, toolResult } from '../chat';
import { defineIntegration, type Call, type LibraryModule, type Patch } from '../integration';
import { failure, type Operation } from '../operation';
import {
  ATTR_GEN_AI_OPERATION_NAME,
  ATTR_GEN_AI_PROMPT_NAME,
  ATTR_GEN_AI_TOOL_CALL_ARGUMENTS,
  ATTR_GEN_AI_TOOL_CALL_RESULT,
  ATTR_GEN_AI_TOOL_NAME,
  ATTR_JSONRPC_REQUEST_ID,
  ATTR_MCP_METHOD_NAME,
  ATTR_MCP_PROTOCOL_VERSION,
  ATTR_MCP_RESOURCE_URI,
  ATTR_MCP_SESSION_ID,
  ATTR_RPC_STATUS_CODE,
  METRIC_MCP_CLIENT_OPERATION_DURATION,
  METRIC_MCP_SERVER_OPERATION_DURATION,
} from '../semconv';
import { activeTool } from '../upstream';

const DURATION = {
  buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300],
  attributes: [
    ATTR_MCP_METHOD_NAME,
    ATTR_MCP_PROTOCOL_VERSION,
    ATTR_GEN_AI_OPERATION_NAME,
    ATTR_GEN_AI_TOOL_NAME,
    ATTR_GEN_AI_PROMPT_NAME,
    ATTR_RPC_STATUS_CODE,
  ],
};
const DURATIONS = {
  [SpanKind.CLIENT]: {
    ...DURATION,
    name: METRIC_MCP_CLIENT_OPERATION_DURATION,
    description: 'Duration of MCP requests, as seen by the client.',
  },
  [SpanKind.SERVER]: {
    ...DURATION,
    name: METRIC_MCP_SERVER_OPERATION_DURATION,
    description: 'Duration of MCP requests, as seen by the server.',
  },
};

interface Request {
  id?: unknown;
  method: string;
  params?: any;
}

function start(
  call: Call,
  kind: SpanKind.CLIENT | SpanKind.SERVER,
  { id, method, params }: Request,
  parentContext?: Context
): Operation | undefined {
  const { instance } = call;
  const uri = params?.uri;
  const attributes: Attributes = {
    [ATTR_MCP_METHOD_NAME]: method,
    [ATTR_MCP_PROTOCOL_VERSION]: text(
      instance?._negotiatedProtocolVersion ?? instance?._transport?._protocolVersion
    ),
    [ATTR_MCP_SESSION_ID]: text(instance?._transport?.sessionId),
    [ATTR_MCP_RESOURCE_URI]: uri == null ? undefined : String(uri),
    [ATTR_JSONRPC_REQUEST_ID]: id == null ? undefined : String(id),
  };
  const target = method === 'tools/call' || method === 'prompts/get' ? text(params?.name) : '';
  if (method === 'tools/call') {
    attributes[ATTR_GEN_AI_OPERATION_NAME] = 'execute_tool';
    attributes[ATTR_GEN_AI_TOOL_NAME] = target;
    attributes[ATTR_GEN_AI_TOOL_CALL_ARGUMENTS] = JSON.stringify(params?.arguments);
  } else if (method === 'prompts/get') {
    attributes[ATTR_GEN_AI_PROMPT_NAME] = target;
  }
  // The conventions want one span for a tool, so a framework's own is described.
  const isCall = method === 'tools/call' && kind === SpanKind.CLIENT && target;
  return call.operation({
    name: target ? `${method} ${target}` : method,
    kind,
    // A server can run in the process of its client, and ask that for things.
    nested: true,
    attributes,
    parentContext,
    span: isCall ? activeTool(target) : undefined,
    duration: DURATIONS[kind],
  });
}

function finish(invocation: Operation, result: any, { args: [request] }: Call): void {
  if (request?.method !== 'tools/call') return;
  const value = toolResult(result?.content, result?.structuredContent);
  invocation.span.setAttributes({ [ATTR_GEN_AI_TOOL_CALL_RESULT]: JSON.stringify(value) });
  // This ends the span.
  if (result?.isError) invocation.fail({ errorType: '_OTHER' });
}

/** By the conventions these are the client's mistakes, so not errors of the server. */
const CLIENT_MISTAKES: ReadonlySet<unknown> = new Set([-32700, -32600, -32601, -32602, -32002]);

/** Record a protocol error by its code. Others never made it into an answer. */
function fail(invocation: Operation, error: unknown): void {
  const code = number((error as { code?: unknown } | undefined)?.code);
  if (code === undefined) return invocation.fail(failure(error));
  invocation.setAttribute(ATTR_RPC_STATUS_CODE, String(code));
  invocation.fail({ ...failure(error), errorType: String(code) });
}

/** What the server answers when a handler throws. */
function answerError(invocation: Operation, error: unknown): void {
  const code = (error as { code?: unknown } | undefined)?.code;
  if (!CLIENT_MISTAKES.has(code)) return fail(invocation, error);
  invocation.setAttribute(ATTR_RPC_STATUS_CODE, String(code));
  invocation.stop();
}

const send: Patch<Operation> = {
  on: '',
  method: 'request',
  start: (call) => start(call, SpanKind.CLIENT, call.params),
  finish,
  fail,
  prepare(invocation, call) {
    const { params, ...request } = call.args[0];
    const _meta = { ...params?._meta };
    propagation.inject(invocation.getContext(), _meta);
    if (Object.keys(_meta).length) call.args[0] = { ...request, params: { ...params, _meta } };
  },
};

const answer: Pick<Patch<Operation>, 'start' | 'finish' | 'fail'> = {
  start(call) {
    const meta = call.params.params?._meta;
    const parent = meta?.traceparent ? propagation.extract(context.active(), meta) : undefined;
    return start(call, SpanKind.SERVER, call.params, parent);
  },
  finish,
  fail: answerError,
};

const register: Patch = {
  on: '',
  method: 'setRequestHandler',
  // The protocol class stores what it calls when a request comes in.
  returns(call) {
    const { instance } = call;
    const handlers: Map<string, (...args: any[]) => any> | undefined = instance._requestHandlers;
    for (const [method, handler] of handlers ?? []) {
      const handle = (...args: any[]) => handler.apply(instance, args);
      if (!recorded.has(handler)) {
        const wrapped = call.wrap(handle, {
          ...answer,
          start: (request) => answer.start!({ ...request, instance }),
        });
        recorded.add(wrapped);
        handlers!.set(method, wrapped);
      }
    }
    return [];
  },
};
const recorded = new WeakSet<object>();

const library = (name: string, className: string, files?: string[]): LibraryModule => ({
  name,
  files,
  withoutMain: files !== undefined,
  patches: [send, register].map((patch) => ({ ...patch, on: `${className}.prototype` })),
});

const inBothFormats = (file: string) => ['cjs', 'esm'].map((format) => `dist/${format}/${file}`);

export default defineIntegration('mcp', [
  library('@modelcontextprotocol/sdk', 'Protocol', inBothFormats('shared/protocol.js')),
  library('@modelcontextprotocol/client', 'Client'),
  library('@modelcontextprotocol/server', 'Server'),
]);
