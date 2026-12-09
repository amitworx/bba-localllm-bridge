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
  private mode: 'undecided' | 'stream' | 'hold' = 'undecided';
  private pending = '';
  private held = '';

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
    this.pending += text;

    if (this.mode === 'undecided') {
      const trimmed = this.pending.trimStart();
      if (!trimmed) {
        return;
      }
      if (trimmed.startsWith('{') || trimmed.startsWith('```') || trimmed.startsWith('[')) {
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

    const markerIndex = findFirstMarker(this.pending);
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

  end(): void {
    const remaining = this.pending + this.held;
    this.pending = '';
    this.held = '';
    if (!remaining) {
      return;
    }
    const { text, calls } = extractToolCalls(remaining, this.toolNames);
    this.emitText(text);
    for (const call of calls) {
      this.sink.toolCall(newId(), call.name, call.input);
    }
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
  return { text: source, calls: [] };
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
  for (const marker of START_MARKERS) {
    for (let length = Math.min(marker.length - 1, text.length); length > longest; length -= 1) {
      if (marker.startsWith(text.slice(text.length - length))) {
        longest = length;
        break;
      }
    }
  }
  return longest;
}
