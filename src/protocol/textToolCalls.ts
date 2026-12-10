// Fallback for models whose server does not turn their tool calls into
// structured `tool_calls`, so the call arrives as plain text. Recognises:
//   <tool_call>{"name": ..., "arguments": {...}}</tool_call>        (Hermes / Qwen)
//   <tool_call><function=name><parameter=k>v</parameter></function></tool_call>  (Qwen3-Coder)
//   [TOOL_CALLS][{"name": ..., "arguments": {...}}]                 (Mistral)
//   a reply that is only a JSON call, optionally in a ```json fence  (Llama style)
// Only calls to tools that were actually offered are converted; anything else
// stays visible as text so nothing is silently dropped.

import type { ChatSink } from '../backends/chat';

const START_MARKERS = ['<tool_call>', '<function=', '[TOOL_CALLS]'];
const FENCE = '```';

interface ParsedCall {
  name: string;
  input: object;
}

let counter = 0;
function newId(): string {
  counter += 1;
  return `text-call-${Date.now().toString(36)}-${counter}`;
}

export class TextToolCallParser {
  private mode: 'undecided' | 'stream' | 'fence' | 'hold' = 'undecided';
  private pending = '';
  private held = '';
  private fence = '';
  private readonly fencedCalls: ParsedCall[] = [];
  /** Newlines still to drop after a code block that was turned into a call. */
  private skipNewlines = 0;

  constructor(
    private readonly toolNames: ReadonlySet<string>,
    private readonly sink: ChatSink
  ) {}

  push(text: string): void {
    if (!text) {
      return;
    }
    if (this.mode === 'hold') {
      this.held += text;
      return;
    }
    if (this.mode === 'fence') {
      this.fence += text;
      this.closeFenceIfComplete();
      return;
    }
    this.pending += this.dropSkippedNewlines(text);

    if (this.mode === 'undecided') {
      const trimmed = this.pending.trimStart();
      if (!trimmed) {
        return;
      }
      if (START_MARKERS.some((marker) => marker.length > trimmed.length && marker.startsWith(trimmed))) {
        // Could still become a start marker or a wrapper tag: wait for more text.
        return;
      }
      if (
        trimmed.startsWith('{') ||
        trimmed.startsWith('```') ||
        trimmed.startsWith('[') ||
        (trimmed.startsWith('<') && !startsWithMarkerPrefix(trimmed))
      ) {
        // Might be a bare JSON call: hold the whole reply and decide at the end.
        this.mode = 'hold';
        this.held = this.pending;
        this.pending = '';
        return;
      }
      if (trimmed.length < 3 && '```'.startsWith(trimmed)) {
        return;
      }
      this.mode = 'stream';
    }

    this.scanStream();
  }

  private scanStream(): void {
    const markerIndex = findFirstMarker(this.pending);
    const fenceIndex = this.pending.indexOf(FENCE);
    if (fenceIndex !== -1 && (markerIndex === -1 || fenceIndex < markerIndex)) {
      // A code block mid-reply: hold it until it closes, then decide whether it is a call.
      this.emitText(this.pending.slice(0, fenceIndex));
      this.fence = this.pending.slice(fenceIndex);
      this.pending = '';
      this.mode = 'fence';
      this.closeFenceIfComplete();
      return;
    }
    if (markerIndex !== -1) {
      this.emitText(this.pending.slice(0, markerIndex));
      this.held = this.pending.slice(markerIndex);
      this.pending = '';
      this.mode = 'hold';
      return;
    }

    const keep = partialMarkerSuffixLength(this.pending);
    this.emitText(this.pending.slice(0, this.pending.length - keep));
    this.pending = this.pending.slice(this.pending.length - keep);
  }

  private closeFenceIfComplete(): void {
    const firstNewline = this.fence.indexOf('\n');
    if (firstNewline === -1) {
      return;
    }
    const close = this.fence.indexOf(FENCE, firstNewline);
    if (close === -1) {
      return;
    }
    const block = this.fence.slice(0, close + FENCE.length);
    let rest = this.fence.slice(close + FENCE.length);
    this.fence = '';
    this.mode = 'stream';
    const calls = parseCallSequence(block, this.toolNames);
    if (calls.length) {
      this.fencedCalls.push(...calls);
      this.skipNewlines = 2;
      rest = this.dropSkippedNewlines(rest);
    } else {
      this.emitText(block);
    }
    if (rest) {
      this.pending += rest;
      this.scanStream();
    }
  }

  private dropSkippedNewlines(text: string): string {
    let index = 0;
    while (this.skipNewlines > 0 && index < text.length && (text[index] === '\n' || text[index] === '\r')) {
      if (text[index] === '\n') {
        this.skipNewlines -= 1;
      }
      index += 1;
    }
    if (index < text.length) {
      this.skipNewlines = 0;
    }
    return text.slice(index);
  }

  end(): void {
    const remaining = this.pending + this.fence + this.held;
    this.pending = '';
    this.fence = '';
    this.held = '';
    const { text, calls } = remaining
      ? extractToolCalls(remaining, this.toolNames)
      : { text: '', calls: [] as ParsedCall[] };
    this.emitText(this.fencedCalls.length ? text.replace(/\s+$/, '') : text);
    for (const call of [...this.fencedCalls, ...calls]) {
      this.sink.toolCall(newId(), call.name, call.input);
    }
    this.fencedCalls.length = 0;
  }

  private emitText(text: string): void {
    if (text) {
      this.sink.text(text);
    }
  }
}

export function extractToolCalls(
  source: string,
  toolNames: ReadonlySet<string>
): { text: string; calls: ParsedCall[] } {
  const calls: ParsedCall[] = [];

  // 1) <tool_call> ... </tool_call> blocks (closing tag optional at the very end).
  if (source.includes('<tool_call>')) {
    let dropped = false;
    const text = source.replace(/<tool_call>([\s\S]*?)(?:<\/tool_call>|$)/g, (block, inner: string) => {
      if (!inner.trim()) {
        dropped = true;
        return '';
      }
      const parsed = parseCallBody(inner, toolNames);
      if (!parsed.length) {
        return block;
      }
      calls.push(...parsed);
      return '';
    });
    return { text: calls.length || dropped ? text.trim() : text, calls };
  }

  // 2) Bare <function=...> blocks.
  if (source.includes('<function=')) {
    const text = source.replace(/<function=[\s\S]*?(?:<\/function>|$)/g, (block) => {
      const parsed = parseXmlFunctions(block, toolNames);
      if (!parsed.length) {
        return block;
      }
      calls.push(...parsed);
      return '';
    });
    return { text: calls.length ? text.trim() : text, calls };
  }

  // 3) Whole reply is JSON (optionally fenced, optionally [TOOL_CALLS]-prefixed).
  const parsed = parseCallBody(source, toolNames);
  if (parsed.length) {
    return { text: '', calls: parsed };
  }

  // 4) Reply is only several JSON calls, separated by whitespace or code fences.
  const sequence = parseCallSequence(source, toolNames);
  if (sequence.length) {
    return { text: '', calls: sequence };
  }

  // 5) Whole reply is a JSON call inside one wrapper tag, e.g. <xml>{...}</xml>.
  const wrapped = /^\s*<([A-Za-z_][\w-]*)>([\s\S]*)<\/\1>\s*$/.exec(source);
  if (wrapped) {
    const inner = parseCallBody(wrapped[2], toolNames);
    if (inner.length) {
      return { text: '', calls: inner };
    }
  }
  return { text: source, calls: [] };
}

function parseCallSequence(source: string, toolNames: ReadonlySet<string>): ParsedCall[] {
  const calls: ParsedCall[] = [];
  let leftover = '';
  let index = 0;
  while (index < source.length) {
    if (source[index] !== '{') {
      leftover += source[index];
      index += 1;
      continue;
    }
    const end = findJsonObjectEnd(source, index);
    if (end === -1) {
      return [];
    }
    const parsed = parseCallBody(source.slice(index, end + 1), toolNames);
    if (parsed.length !== 1) {
      return [];
    }
    calls.push(parsed[0]);
    index = end + 1;
  }
  // Only fences, language labels and whitespace may remain between the calls.
  return leftover.replace(/```[a-zA-Z]*/g, '').trim() ? [] : calls;
}

function findJsonObjectEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (char === '\\') {
        i += 1;
      } else if (char === '"') {
        inString = false;
      }
    } else if (char === '"') {
      inString = true;
    } else if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function startsWithMarkerPrefix(text: string): boolean {
  // The reply may begin with a real start marker (or a partial one); those are
  // handled by marker detection, so do not switch to whole-reply holding.
  return START_MARKERS.some((marker) => text.startsWith(marker));
}

function parseCallBody(body: string, toolNames: ReadonlySet<string>): ParsedCall[] {
  if (body.includes('<function=')) {
    return parseXmlFunctions(body, toolNames);
  }
  let text = body.trim();
  if (text.startsWith('[TOOL_CALLS]')) {
    text = text.slice('[TOOL_CALLS]'.length).trim();
  }
  const fence = /^```[a-zA-Z]*\s*([\s\S]*?)\s*```$/.exec(text);
  if (fence) {
    text = fence[1].trim();
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return [];
  }
  const items = Array.isArray(json) ? json : [json];
  const result: ParsedCall[] = [];
  for (const item of items) {
    const call = normalizeCall(item, toolNames);
    if (!call) {
      return [];
    }
    result.push(call);
  }
  return result;
}

function normalizeCall(item: unknown, toolNames: ReadonlySet<string>): ParsedCall | undefined {
  if (!item || typeof item !== 'object') {
    return undefined;
  }
  const record = item as Record<string, unknown>;
  const fn = (record.function && typeof record.function === 'object' ? record.function : record) as Record<string, unknown>;
  const name = fn.name;
  if (typeof name !== 'string' || !toolNames.has(name)) {
    return undefined;
  }
  let args = fn.arguments ?? fn.parameters ?? {};
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      return undefined;
    }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return undefined;
  }
  return { name, input: args as object };
}

function parseXmlFunctions(body: string, toolNames: ReadonlySet<string>): ParsedCall[] {
  const result: ParsedCall[] = [];
  const functionPattern = /<function=([^>\s]+)>([\s\S]*?)(?:<\/function>|$)/g;
  for (const match of body.matchAll(functionPattern)) {
    const name = match[1].trim();
    if (!toolNames.has(name)) {
      return [];
    }
    const input: Record<string, unknown> = {};
    for (const param of match[2].matchAll(/<parameter=([^>\s]+)>([\s\S]*?)(?:<\/parameter>|(?=<parameter=)|$)/g)) {
      input[param[1].trim()] = coerceValue(param[2].replace(/^\r?\n/, '').replace(/\r?\n$/, ''));
    }
    result.push({ name, input });
  }
  return result;
}

function coerceValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (/^(true|false|null|-?\d+(\.\d+)?)$/.test(trimmed) || /^[[{]/.test(trimmed)) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return raw;
    }
  }
  return raw;
}

function findFirstMarker(text: string): number {
  let first = -1;
  for (const marker of START_MARKERS) {
    const index = text.indexOf(marker);
    if (index !== -1 && (first === -1 || index < first)) {
      first = index;
    }
  }
  return first;
}

function partialMarkerSuffixLength(text: string): number {
  let longest = 0;
  for (const marker of [...START_MARKERS, FENCE]) {
    for (let length = Math.min(marker.length - 1, text.length); length > longest; length -= 1) {
      if (marker.startsWith(text.slice(text.length - length))) {
        longest = length;
        break;
      }
    }
  }
  return longest;
}
