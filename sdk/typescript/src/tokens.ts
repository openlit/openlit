/**
 * Estimates token counts for the calls whose provider gives none.
 *
 * Every kind of character has a weight, fitted to what the tokenizers of OpenAI and
 * Anthropic make of it. `sdk/shared/tokens.json` has them, for all SDKs.
 */
import { readData } from './data';
import { parseJson } from './chat';

interface Size {
  match: string;
  weights: number[];
  request: number;
  message: number;
  toolCall: number;
  /** For each call after the first in one answer. */
  parallelCall: number;
  tools: number;
  toolText: number;
}

interface Content {
  model?: string;
  input?: unknown;
  output?: unknown;
  instructions?: unknown;
  tools?: unknown;
}

let data: { kinds: RegExp[]; models: (Size & { matches: RegExp })[] } | undefined;

function load() {
  const { characters, models } = readData<{
    characters: Record<string, string>;
    models: Size[];
  }>('tokens.json');
  return {
    kinds: Object.values(characters).map((kind) => new RegExp(kind, 'gu')),
    models: models.map((size) => ({ ...size, matches: new RegExp(size.match) })),
  };
}

/** The tokens of a request and its answer, if both are known text. */
export function estimateTokens(content: Content): { input: number; output: number } | undefined {
  const given = items(content.input);
  const instructions = items(content.instructions);
  const tools = items(content.tools);
  const asked = given.flatMap((message) => items(message?.parts));
  const answered = items(content.output).flatMap((message) => items(message?.parts));
  // Images and sound have tokens that no text tells.
  if (!asked.length || !answered.some(textOf)) return undefined;
  if ([...instructions, ...asked, ...answered].some((part) => textOf(part) === undefined)) {
    return undefined;
  }
  data ??= load();
  const { kinds, models } = data;
  const name = content.model?.toLowerCase() ?? '';
  const size = models.find(({ matches }) => matches.test(name))!;

  const count = (values: (string | undefined)[]) => {
    const text = values.filter(Boolean).join('\n');
    return kinds.reduce(
      (sum, kind, index) => sum + (text.match(kind)?.length ?? 0) * size.weights[index]!,
      0
    );
  };
  const parts = (values: any[]) => {
    const calls = values.filter(({ type }) => String(type).startsWith('tool_call')).length;
    return count(values.map(textOf)) + calls * size.toolCall;
  };

  const messages = given.length + (instructions.length ? 1 : 0);
  let input = size.request + messages * size.message + parts(asked) + parts(instructions);
  if (tools.length) {
    const described = tools.flatMap((tool) => [tool?.name, tool?.description, tool?.parameters]);
    input += size.tools + count(described.map(asJson)) * size.toolText;
  }
  const calls = answered.filter(({ type }) => type === 'tool_call').length;
  const output = parts(answered) + Math.max(calls - 1, 0) * size.parallelCall;
  return { input: Math.floor(input + 0.5), output: Math.floor(output + 0.5) };
}

function items(value: unknown): any[] {
  const parsed = parseJson(value);
  return Array.isArray(parsed) ? parsed : [];
}

/** The text of a message part, or undefined if it is something else. */
function textOf(part: any): string | undefined {
  if (part?.type === 'tool_call') return `${part.name ?? ''}\n${asJson(part.arguments)}`;
  if (part?.type === 'tool_call_response') return asJson(part.response);
  return typeof part?.content === 'string' && part.type !== 'blob' ? part.content : undefined;
}

function asJson(value: unknown): string {
  return typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);
}
