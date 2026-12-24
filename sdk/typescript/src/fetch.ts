/**
 * Records asking a provider for a response it kept.
 *
 * No model runs, so there is no usage: the call that made the response has it.
 * `@opentelemetry/genai-util` has no type for this yet.
 */
import type { MessagePart, OutputMessages } from '@opentelemetry/genai-util';
import { ATTR_SERVER_ADDRESS, ATTR_SERVER_PORT } from '@opentelemetry/semantic-conventions';
import { toolDefinitions } from './chat';
import type { Call } from './integration';
import { CLIENT_DURATION } from './memory';
import type { Operation } from './operation';
import {
  ATTR_GEN_AI_OPERATION_NAME,
  ATTR_GEN_AI_OUTPUT_MESSAGES,
  ATTR_GEN_AI_PROVIDER_NAME,
  ATTR_GEN_AI_REQUEST_STREAM,
  ATTR_GEN_AI_RESPONSE_FINISH_REASONS,
  ATTR_GEN_AI_RESPONSE_ID,
  ATTR_GEN_AI_RESPONSE_MODEL,
  ATTR_GEN_AI_SYSTEM_INSTRUCTIONS,
  ATTR_GEN_AI_TOOL_DEFINITIONS,
  GEN_AI_REQUEST_STREAM_CURSOR,
  GEN_AI_RESPONSE_SERVICE_TIER,
  GEN_AI_RESPONSE_STATUS,
} from './semconv';

interface Fetch {
  provider: string;
  id: unknown;
  streaming?: boolean;
  /** Where to pick up a stream that broke off. */
  cursor?: unknown;
  server?: { serverAddress?: string; serverPort?: number };
}

export function startFetch(call: Call, fetch: Fetch): Operation | undefined {
  if (typeof fetch.id !== 'string') return undefined;
  const name = 'fetch_response';
  return call.operation({
    name,
    attributes: {
      [ATTR_GEN_AI_OPERATION_NAME]: name,
      [ATTR_GEN_AI_PROVIDER_NAME]: fetch.provider,
      [ATTR_GEN_AI_RESPONSE_ID]: fetch.id,
      [ATTR_GEN_AI_REQUEST_STREAM]: fetch.streaming || undefined,
      [GEN_AI_REQUEST_STREAM_CURSOR]: fetch.cursor == null ? undefined : String(fetch.cursor),
      [ATTR_SERVER_ADDRESS]: fetch.server?.serverAddress,
      [ATTR_SERVER_PORT]: fetch.server?.serverPort,
    },
    duration: CLIENT_DURATION,
  });
}

export interface Fetched {
  model?: string;
  status?: string;
  serviceTier?: string;
  finishReasons?: string[];
  output?: OutputMessages;
  system?: MessagePart[];
  tools?: unknown;
}

const json = (value: unknown[] | undefined) => (value?.length ? JSON.stringify(value) : undefined);

export function finishFetch(invocation: Operation, fetched: Fetched): void {
  invocation.setAttributes({
    [ATTR_GEN_AI_RESPONSE_MODEL]: fetched.model,
    [GEN_AI_RESPONSE_STATUS]: fetched.status,
    [GEN_AI_RESPONSE_SERVICE_TIER]: fetched.serviceTier,
    [ATTR_GEN_AI_RESPONSE_FINISH_REASONS]: fetched.finishReasons?.length
      ? fetched.finishReasons
      : undefined,
    [ATTR_GEN_AI_OUTPUT_MESSAGES]: json(fetched.output),
    [ATTR_GEN_AI_SYSTEM_INSTRUCTIONS]: json(fetched.system),
    [ATTR_GEN_AI_TOOL_DEFINITIONS]: json(toolDefinitions(fetched.tools)),
  });
}
