// Token estimation for VS Code's context budgeting. The local servers do not
// expose a tokenizer we can call cheaply, so this is a script-aware estimate,
// corrected per model by the prompt sizes the servers report back.
// No `vscode` imports: unit tested.

import type { NeutralMessage, NeutralPart } from './messages';

/** Rough budget for one image in a vision model's prompt. */
export const IMAGE_TOKEN_ESTIMATE = 768;

/**
 * Weights per character, checked against the Qwen3.5 tokenizer (see
 * tokens.test.ts). ASCII text averages about four characters per token, but
 * digits are usually one token each, and non-Latin scripts take far more
 * tokens per character than characters/4 suggests.
 */
function weight(codePoint: number, previous: number, next: number): number {
  if (isDigit(codePoint)) {
    return 1;
  }
  if (codePoint < 0x80) {
    // Separators inside numbers, dates and hex values rarely merge.
    return isDigit(previous) || isDigit(next) ? 0.75 : 0.25;
  }
  if (
    (codePoint >= 0x3000 && codePoint <= 0x9fff) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7af) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xff00 && codePoint <= 0xffef)
  ) {
    return 0.5; // CJK, Hangul and full-width forms
  }
  if ((codePoint >= 0xc0 && codePoint <= 0x24f) || (codePoint >= 0x370 && codePoint <= 0x4ff)) {
    return 0.3; // accented Latin, Greek, Cyrillic
  }
  if (codePoint > 0xffff) {
    return 1; // emoji and other astral symbols
  }
  return 0.5; // other scripts: Devanagari, Arabic, Thai, ...
}

function isDigit(codePoint: number): boolean {
  return codePoint >= 0x30 && codePoint <= 0x39;
}

export function estimateTextTokens(text: string): number {
  if (!text) {
    return 0;
  }
  const points = Array.from(text, (char) => char.codePointAt(0) ?? 0);
  let total = 0;
  for (let index = 0; index < points.length; index += 1) {
    total += weight(points[index], points[index - 1] ?? -1, points[index + 1] ?? -1);
  }
  return Math.max(1, Math.ceil(total));
}

export type TokenPart =
  | { kind: 'text'; text: string }
  | { kind: 'toolCall'; name: string; input: unknown }
  | { kind: 'image'; byteLength: number };

export function estimatePartTokens(part: TokenPart): number {
  switch (part.kind) {
    case 'text':
      return estimateTextTokens(part.text);
    case 'toolCall':
      return estimateTextTokens(part.name) + estimateTextTokens(JSON.stringify(part.input ?? {}));
    case 'image':
      return IMAGE_TOKEN_ESTIMATE;
  }
}

/** Chat templates add role markers around every message. */
export const MESSAGE_OVERHEAD_TOKENS = 4;

const MIN_FACTOR = 0.6;
const MAX_FACTOR = 2;
/** Below this, chat-template overhead dominates and the ratio says little. */
const MIN_SAMPLE_TOKENS = 200;
const SMOOTHING = 0.3;

/**
 * Per-model correction factor, learned from the prompt sizes the server
 * reports (Ollama prompt_eval_count, OpenAI usage.prompt_tokens).
 */
export class TokenCalibration {
  private readonly factors = new Map<string, number>();

  factor(model: string): number {
    return this.factors.get(model) ?? 1;
  }

  record(model: string, estimated: number, actual: number | undefined): void {
    if (!actual || actual <= 0 || estimated < MIN_SAMPLE_TOKENS) {
      return;
    }
    const ratio = Math.min(MAX_FACTOR, Math.max(MIN_FACTOR, actual / estimated));
    const current = this.factors.get(model);
    this.factors.set(model, current === undefined ? ratio : current + (ratio - current) * SMOOTHING);
  }
}

/** Estimate of what a request costs: message contents, template overhead and the tool schemas. */
export function estimateRequestTokens(
  messages: readonly NeutralMessage[],
  tools: readonly { name: string; description?: string; inputSchema?: object }[]
): number {
  let total = 0;
  for (const message of messages) {
    total += MESSAGE_OVERHEAD_TOKENS;
    for (const part of message.parts) {
      total += estimatePartTokens(toTokenPart(part));
    }
  }
  return total + (tools.length ? estimateTextTokens(JSON.stringify(tools)) : 0);
}

function toTokenPart(part: NeutralPart): TokenPart {
  switch (part.kind) {
    case 'text':
      return part;
    case 'toolCall':
      return { kind: 'toolCall', name: part.name, input: part.input };
    case 'toolResult':
      return { kind: 'text', text: part.content };
    case 'image':
      return { kind: 'image', byteLength: part.data.length };
  }
}
