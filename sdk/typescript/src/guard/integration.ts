/**
 * Auto-guard integration layer.
 *
 * setupAutoGuards wraps LLM provider methods so that guards run on every
 * call without any changes to existing instrumentation code.
 *
 * Call chain after setup:
 *
 *   User call
 *     -> Guard wrapper  (preflight -> may deny/redact)
 *       -> Instrumentor wrapper  (OTel telemetry)
 *         -> Original SDK method  (actual API call)
 *       <- Instrumentor wrapper
 *     <- Guard wrapper  (postflight -> may redact/warn)
 *   <- Returns to user
 *
 * **Streaming limitation**: postflight guards require a complete response
 * object with `choices[].message.content` (or equivalent). Streaming
 * responses yield incremental chunks that extractors cannot fully
 * reassemble, so postflight guards are silently skipped for streamed
 * completions. Preflight guards always run.
 *
 * Must stay in sync with: sdk/python/src/openlit/guard/_integration.py
 */

import { Guard, GuardAction, GuardDeniedError, GuardPhase } from './base';
import { Pipeline } from './pipeline';
import { PromptInjection } from './prompt-injection';

let warnedStreamingPostflight = false;

function hasPostflightGuard(pipeline: Pipeline): boolean {
  return pipeline.guards.some((g) => g.supportsPhase(GuardPhase.POSTFLIGHT));
}

function isStreamLike(value: any): boolean {
  return (
    value != null &&
    (typeof value[Symbol.asyncIterator] === 'function' ||
      typeof value.tee === 'function' ||
      typeof value.toReadableStream === 'function')
  );
}

// ---------------------------------------------------------------------------
// Provider-specific text extractors
// ---------------------------------------------------------------------------

type Extractor = (arg: any) => string;

export function extractOpenAIInput(kwargs: Record<string, any>): string {
  const messages = kwargs.messages || kwargs.input || [];
  if (typeof messages === 'string') return messages;
  const parts: string[] = [];
  if (Array.isArray(messages)) {
    for (const m of messages) {
      if (typeof m === 'object' && m !== null) {
        const content = m.content ?? '';
        if (typeof content === 'string') parts.push(content);
      } else if (typeof m === 'string') {
        parts.push(m);
      }
    }
  }
  return parts.join(' ');
}

export function extractOpenAIOutput(response: any): string {
  try {
    const choices = response?.choices;
    if (choices && Array.isArray(choices)) {
      return choices
        .map((c: any) => c?.message?.content || '')
        .join(' ');
    }
    const output = response?.output;
    if (output && Array.isArray(output)) {
      const parts: string[] = [];
      for (const item of output) {
        const content = item?.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            const text = block?.text;
            if (text) parts.push(text);
          }
        } else if (typeof content === 'string') {
          parts.push(content);
        }
      }
      return parts.join(' ');
    }
  } catch {
    // ignore
  }
  return '';
}

export function extractAnthropicInput(kwargs: Record<string, any>): string {
  const messages = kwargs.messages || [];
  const parts: string[] = [];
  if (Array.isArray(messages)) {
    for (const m of messages) {
      if (typeof m === 'object' && m !== null) {
        const content = m.content ?? '';
        if (typeof content === 'string') {
          parts.push(content);
        } else if (Array.isArray(content)) {
          for (const block of content) {
            if (typeof block === 'object' && block?.type === 'text') {
              parts.push(block.text || '');
            }
          }
        }
      }
    }
  }
  return parts.join(' ');
}

export function extractAnthropicOutput(response: any): string {
  try {
    const content = response?.content;
    if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const block of content) {
        const text = block?.text;
        if (text) parts.push(text);
      }
      return parts.join(' ');
    }
  } catch {
    // ignore
  }
  return '';
}

export function extractGenericInput(kwargs: Record<string, any>): string {
  for (const key of ['messages', 'message', 'prompt', 'input', 'text']) {
    const val = kwargs[key];
    if (val == null) continue;
    if (typeof val === 'string') return val;
    if (Array.isArray(val)) {
      const parts: string[] = [];
      for (const item of val) {
        if (typeof item === 'string') {
          parts.push(item);
        } else if (typeof item === 'object' && item !== null) {
          parts.push(item.content || '');
        }
      }
      return parts.join(' ');
    }
  }
  return '';
}

export function extractGenericOutput(response: any): string {
  try {
    const choices = response?.choices;
    if (choices && Array.isArray(choices)) {
      return choices
        .map((c: any) => c?.message?.content || '')
        .join(' ');
    }
  } catch {
    // ignore
  }
  try {
    const content = response?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const block of content) {
        const text = block?.text;
        if (text) parts.push(text);
      }
      if (parts.length) return parts.join(' ');
    }
  } catch {
    // ignore
  }
  try {
    if (response?.text) return response.text;
  } catch {
    // ignore
  }
  return '';
}

// ---------------------------------------------------------------------------
// Methods to guard: (npmPackage, protoPath, methodName, inputExtractor, outputExtractor)
// ---------------------------------------------------------------------------

interface GuardedMethod {
  npmPackage: string;
  protoPath: string[];
  methodName: string;
  extractInput: Extractor;
  extractOutput: Extractor;
}

const GUARDED_METHODS: GuardedMethod[] = [
  // OpenAI
  { npmPackage: 'openai', protoPath: ['OpenAI', 'Chat', 'Completions', 'prototype'], methodName: 'create', extractInput: extractOpenAIInput, extractOutput: extractOpenAIOutput },
  { npmPackage: 'openai', protoPath: ['OpenAI', 'Responses', 'prototype'], methodName: 'create', extractInput: extractOpenAIInput, extractOutput: extractOpenAIOutput },
  // Anthropic
  { npmPackage: '@anthropic-ai/sdk', protoPath: ['Anthropic', 'Messages', 'prototype'], methodName: 'create', extractInput: extractAnthropicInput, extractOutput: extractAnthropicOutput },
  // Groq
  { npmPackage: 'groq-sdk', protoPath: ['Groq', 'Chat', 'Completions', 'prototype'], methodName: 'create', extractInput: extractGenericInput, extractOutput: extractGenericOutput },
  // Mistral
  { npmPackage: '@mistralai/mistralai', protoPath: ['Mistral', 'chat', 'prototype'], methodName: 'complete', extractInput: extractGenericInput, extractOutput: extractGenericOutput },
  // Cohere
  { npmPackage: 'cohere-ai', protoPath: ['CohereClientV2', 'prototype'], methodName: 'chat', extractInput: extractGenericInput, extractOutput: extractGenericOutput },
  // Together
  { npmPackage: 'together-ai', protoPath: ['Together', 'Chat', 'Completions', 'prototype'], methodName: 'create', extractInput: extractGenericInput, extractOutput: extractGenericOutput },
  // Bedrock (AWS)
  { npmPackage: '@aws-sdk/client-bedrock-runtime', protoPath: ['BedrockRuntimeClient', 'prototype'], methodName: 'send', extractInput: extractGenericInput, extractOutput: extractGenericOutput },
  // Google Generative AI
  { npmPackage: '@google/generative-ai', protoPath: ['GenerativeModel', 'prototype'], methodName: 'generateContent', extractInput: extractGenericInput, extractOutput: extractGenericOutput },
];

// ---------------------------------------------------------------------------
// Preflight / Postflight
// ---------------------------------------------------------------------------

type TextPath = Array<string | number>;

function textKeyOrder(extractInput: Extractor): string[] {
  if (extractInput === extractOpenAIInput) {
    return ['messages', 'input', 'message', 'prompt', 'text'];
  }
  return ['messages', 'message', 'prompt', 'input', 'text'];
}

/**
 * Return a path for every independent text field in `kwargs`.
 *
 * A path is a list of object keys and array indexes locating a string the
 * guards should inspect. Recognised containers are checked in the same order
 * as the provider extractors and the first one present wins. A multi-turn
 * `messages` array therefore yields one path per turn instead of a single
 * concatenated blob that can only be written back to the last message.
 */
function textPaths(kwargs: Record<string, any>, keys: string[]): TextPath[] {
  const paths: TextPath[] = [];
  for (const key of keys) {
    const value = kwargs[key];
    if (!value) continue;
    if (typeof value === 'string') {
      paths.push([key]);
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => {
        if (typeof item === 'string') {
          paths.push([key, index]);
        } else if (typeof item === 'object' && item !== null) {
          const content = item.content;
          if (typeof content === 'string') {
            paths.push([key, index, 'content']);
          } else if (Array.isArray(content)) {
            content.forEach((block, blockIndex) => {
              if (typeof block === 'string') {
                paths.push([key, index, 'content', blockIndex]);
              } else if (typeof block === 'object' && block !== null && typeof block.text === 'string') {
                paths.push([key, index, 'content', blockIndex, 'text']);
              }
            });
          }
        }
      });
    }
    return paths;
  }
  return paths;
}

function readTextAtPath(kwargs: Record<string, any>, path: TextPath): string | null {
  let value: any = kwargs;
  for (const step of path) {
    if (value == null || typeof value !== 'object') return null;
    value = value[step];
  }
  return typeof value === 'string' ? value : null;
}

/** Return a copy of `container` with the string at `path` replaced. */
function writeTextAtPath(container: any, path: TextPath, text: string): any {
  const [step, ...rest] = path;
  const replacement = rest.length === 0 ? text : writeTextAtPath(container[step], rest, text);
  if (Array.isArray(container)) {
    const copied = [...container];
    copied[step as number] = replacement;
    return copied;
  }
  return { ...container, [step]: replacement };
}

/**
 * Run preflight guards on every text field and return the (possibly
 * redacted) kwargs. Throws GuardDeniedError when a guard denies.
 *
 * Exported for tests.
 */
export function applyPreflight(
  pipeline: Pipeline,
  kwargs: Record<string, any>,
  extractInput: Extractor,
): Record<string, any> {
  const slots: Array<{ path: TextPath; text: string }> = [];
  for (const path of textPaths(kwargs, textKeyOrder(extractInput))) {
    const text = readTextAtPath(kwargs, path);
    if (text) slots.push({ path, text });
  }

  if (slots.length === 0) {
    // Unstructured input: fall back to the provider extractor so that deny
    // still sees the whole text when no writable field is known.
    const inputText = extractInput(kwargs);
    if (!inputText) return kwargs;
    const result = pipeline.evaluate(inputText, 'preflight');
    if (result.action === GuardAction.DENY) {
      throw new GuardDeniedError(result);
    }
    return kwargs;
  }

  // Prompt injection can be split across turns, so it sees the conversation
  // as a whole. Every other guard runs on each field on its own, and a
  // redaction is written back to the field it came from. The per-field guards
  // run first so that a prompt-injection classifier only sees redacted text,
  // as it did when every guard ran on the joined text in configured order.
  const contextGuards = pipeline.guards.filter((g) => g instanceof PromptInjection);
  const slotGuards = pipeline.guards.filter((g) => !(g instanceof PromptInjection));

  let updated = kwargs;
  const slotTexts = slots.map(({ text }) => text);
  if (slotGuards.length > 0) {
    const slotPipeline = new Pipeline({ guards: slotGuards, failOpen: pipeline.failOpen });
    slots.forEach(({ path, text }, index) => {
      const result = slotPipeline.evaluate(text, 'preflight');
      if (result.action === GuardAction.DENY) {
        throw new GuardDeniedError(result);
      }
      if (result.action === GuardAction.REDACT && result.transformedText !== null) {
        updated = writeTextAtPath(updated, path, result.transformedText);
        slotTexts[index] = result.transformedText;
      }
    });
  }

  if (contextGuards.length > 0) {
    const result = new Pipeline({ guards: contextGuards, failOpen: pipeline.failOpen })
      .evaluate(slotTexts.join('\n'), 'preflight');
    if (result.action === GuardAction.DENY) {
      throw new GuardDeniedError(result);
    }
  }

  return updated;
}

function applyPostflight(
  pipeline: Pipeline,
  response: any,
  extractOutput: Extractor,
): any {
  const outputText = extractOutput(response);
  if (!outputText) {
    // Streamed responses are async-iterables; buffering them here would change
    // the method's return contract, so postflight guards (redaction/moderation)
    // cannot run on streamed output. Warn once rather than skip silently, so the
    // gap is visible to anyone relying on a postflight guard with stream: true.
    if (!warnedStreamingPostflight && hasPostflightGuard(pipeline) && isStreamLike(response)) {
      warnedStreamingPostflight = true;
      console.warn(
        'openlit guard: postflight guards do not run on streamed responses; ' +
          'output is not redacted/moderated when stream is enabled.',
      );
    }
    return response;
  }

  const result = pipeline.evaluate(outputText, 'postflight');

  if (result.action === GuardAction.DENY) {
    throw new GuardDeniedError(result);
  }

  if (result.action === GuardAction.REDACT && result.transformedText !== null) {
    try {
      const choices = response?.choices;
      if (choices && Array.isArray(choices)) {
        for (const choice of choices) {
          if (choice?.message && 'content' in choice.message) {
            choice.message.content = result.transformedText;
          }
        }
      } else {
        const content = response?.content;
        if (Array.isArray(content) && content.length > 0) {
          for (const block of content) {
            if ('text' in block) {
              block.text = result.transformedText;
              break;
            }
          }
        } else if (response && 'text' in response) {
          response.text = result.transformedText;
        }
      }
    } catch {
      // best-effort redaction
    }
  }

  return response;
}

// ---------------------------------------------------------------------------
// Prototype resolver
// ---------------------------------------------------------------------------

function resolveProto(moduleExports: any, protoPath: string[]): any {
  let obj = moduleExports;
  for (const key of protoPath) {
    if (obj == null) return null;
    obj = obj[key];
  }
  return obj;
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export function setupAutoGuards(
  guards: Guard[],
  failOpen = true,
): void {
  const pipeline = new Pipeline({ guards, failOpen });

  try {
    const OpenlitConfig = require('../config').default;
    OpenlitConfig.guardPipeline = pipeline;
  } catch {
    // config not available
  }

  let wrappedCount = 0;
  for (const { npmPackage, protoPath, methodName, extractInput, extractOutput } of GUARDED_METHODS) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const mod = require(npmPackage);
      const proto = resolveProto(mod, protoPath);
      if (!proto || typeof proto[methodName] !== 'function') continue;

      const original = proto[methodName];
      proto[methodName] = async function (this: any, ...args: any[]) {
        let params = args[0] || {};

        params = applyPreflight(pipeline, params, extractInput);
        args[0] = params;

        const response = await original.apply(this, args);

        return applyPostflight(pipeline, response, extractOutput);
      };
      wrappedCount++;
    } catch {
      // module not installed, skip silently
    }
  }

  if (wrappedCount > 0) {
    console.log(`[openlit] Auto-guards: wrapped ${wrappedCount}/${GUARDED_METHODS.length} provider methods`);
  }
}
