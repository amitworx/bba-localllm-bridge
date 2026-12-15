// HTTP chat clients for Ollama (/api/chat) and OpenAI-compatible servers such
// as LM Studio (/v1/chat/completions). Free of `vscode` imports so they can be
// unit tested with a fake fetch.

import { NeutralMessage, toOllamaMessages, toOpenAiMessages } from '../protocol/messages';
import { TextToolCallParser } from '../protocol/textToolCalls';

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema?: object;
}

export interface ChatRequest {
  baseUrl: string;
  modelId: string;
  apiKey?: string;
  messages: readonly NeutralMessage[];
  tools: readonly ToolDefinition[];
  toolMode: 'auto' | 'required';
  /** Ollama only: context window to request (options.num_ctx). */
  numCtx?: number;
  timeoutMs: number;
  signal?: AbortSignal;
  /** OpenAI-compatible only: ask for a final usage chunk (stream_options.include_usage). */
  includeUsage?: boolean;
}

/** What the server reported about a finished request. Any field may be missing. */
export interface ChatUsage {
  promptTokens: number | undefined;
  completionTokens: number | undefined;
  /** Time the server spent reading the prompt. */
  promptMs: number | undefined;
  /** Time the server spent generating the reply. */
  generationMs: number | undefined;
}

export interface ChatSink {
  text(value: string): void;
  toolCall(id: string, name: string, input: object): void;
  usage?(value: ChatUsage): void;
}

/** Longest server error text kept in an error message. */
export const MAX_ERROR_BODY_CHARS = 2000;
/** Longest single line (NDJSON chunk or SSE event) accepted from a stream. */
export const MAX_LINE_CHARS = 16 * 1024 * 1024;
/** Largest JSON document (model lists, metadata) accepted. */
export const MAX_JSON_CHARS = 8 * 1024 * 1024;

export class HttpError extends Error {
  readonly status: number;
  readonly responseText: string;

  constructor(url: string, status: number, statusText: string, responseText: string) {
    const detail = responseText ? `: ${responseText}` : '';
    super(`${url} returned ${status} ${statusText}${detail}`);
    this.name = 'HttpError';
    this.status = status;
    this.responseText = responseText;
  }
}

/** The server refused a request that carried tool definitions. */
export class ToolRequestRejectedError extends Error {
  constructor(modelId: string, cause: HttpError) {
    super(
      `Model "${modelId}" rejected a request that included tools (HTTP ${cause.status}: ${cause.responseText || 'no details'}). ` +
        'The model or its chat template may not support tool calling. Pick a tool-capable model, ' +
        'or check the model in "BBA LocalLLM Bridge: Inspect Tool Support".'
    );
    this.name = 'ToolRequestRejectedError';
  }
}

export type FetchImpl = typeof fetch;

export function toWireTools(tools: readonly ToolDefinition[]) {
  return tools.map((tool) => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema || { type: 'object', properties: {} }
    }
  }));
}

export async function runOllamaChat(request: ChatRequest, sink: ChatSink, fetchImpl: FetchImpl = fetch): Promise<void> {
  const output = withTextToolCallFallback(request, sink);
  await runOllamaChatRaw(request, output, fetchImpl);
  output.end();
}

export async function runOpenAiChat(request: ChatRequest, sink: ChatSink, fetchImpl: FetchImpl = fetch): Promise<void> {
  const output = withTextToolCallFallback(request, sink);
  await runOpenAiChatRaw(request, output, fetchImpl);
  output.end();
}

/** When tools were offered, route text through the text-format tool call parser. */
function withTextToolCallFallback(request: ChatRequest, sink: ChatSink): ChatSink & { end(): void } {
  if (!request.tools.length) {
    return { ...sink, end: () => undefined };
  }
  const parser = new TextToolCallParser(new Set(request.tools.map((tool) => tool.name)), sink);
  return {
    text: (value) => parser.push(value),
    toolCall: (id, name, input) => sink.toolCall(id, name, input),
    usage: (value) => sink.usage?.(value),
    end: () => parser.end()
  };
}

async function runOllamaChatRaw(request: ChatRequest, sink: ChatSink, fetchImpl: FetchImpl): Promise<void> {
  const usesTools = request.tools.length > 0;
  const messages = toOllamaMessages(request.messages);
  if (usesTools && request.toolMode === 'required') {
    messages.unshift({
      role: 'system',
      content: 'You must respond by calling one or more of the provided tools.'
    });
  }

  const { response, guard } = await postJson(
    `${request.baseUrl}/api/chat`,
    {
      model: request.modelId,
      messages,
      tools: usesTools ? toWireTools(request.tools) : undefined,
      options: request.numCtx ? { num_ctx: request.numCtx } : undefined,
      stream: true
    },
    request,
    fetchImpl
  );

  await readNdjson<OllamaChunk>(response, guard, (chunk) => reportOllamaMessage(chunk, sink));
}

async function runOpenAiChatRaw(request: ChatRequest, sink: ChatSink, fetchImpl: FetchImpl): Promise<void> {
  const usesTools = request.tools.length > 0;
  const { response, guard } = await postJson(
    `${request.baseUrl}/v1/chat/completions`,
    {
      model: request.modelId,
      messages: toOpenAiMessages(request.messages),
      tools: usesTools ? toWireTools(request.tools) : undefined,
      tool_choice: usesTools ? request.toolMode : undefined,
      stream: true,
      stream_options: request.includeUsage ? { include_usage: true } : undefined
    },
    request,
    fetchImpl
  );

  const calls = new OpenAiToolCallAccumulator();
  let usage: ChatUsage | undefined;
  await readSse(response, guard, (data) => {
    if (data === '[DONE]') {
      return;
    }
    const json = JSON.parse(data) as {
      error?: { message?: string } | string;
      choices?: Array<{ delta?: { content?: string | null; tool_calls?: OpenAiToolDelta[] } }>;
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
      timings?: { prompt_n?: unknown; cache_n?: unknown; prompt_ms?: unknown; predicted_n?: unknown; predicted_ms?: unknown };
    };
    if (json.error) {
      throw new Error(`Server error: ${typeof json.error === 'string' ? json.error : json.error.message}`);
    }
    if (json.usage || json.timings) {
      usage = mergeOpenAiUsage(usage, json.usage, json.timings);
    }
    const delta = json.choices?.[0]?.delta;
    if (delta?.content) {
      sink.text(delta.content);
    }
    calls.add(delta?.tool_calls);
  });
  calls.flush(sink);
  if (usage) {
    sink.usage?.(usage);
  }
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** OpenAI `usage` wins for token counts; llama.cpp `timings` adds durations (and counts when usage is absent). */
function mergeOpenAiUsage(
  previous: ChatUsage | undefined,
  usage: { prompt_tokens?: unknown; completion_tokens?: unknown } | undefined,
  timings: { prompt_n?: unknown; cache_n?: unknown; prompt_ms?: unknown; predicted_n?: unknown; predicted_ms?: unknown } | undefined
): ChatUsage {
  const promptN = num(timings?.prompt_n);
  // llama.cpp counts only newly evaluated prompt tokens in prompt_n; cached ones are in cache_n.
  const timedPrompt = promptN === undefined ? undefined : promptN + (num(timings?.cache_n) ?? 0);
  return {
    promptTokens: num(usage?.prompt_tokens) ?? previous?.promptTokens ?? timedPrompt,
    completionTokens: num(usage?.completion_tokens) ?? previous?.completionTokens ?? num(timings?.predicted_n),
    promptMs: num(timings?.prompt_ms) ?? previous?.promptMs,
    generationMs: num(timings?.predicted_ms) ?? previous?.generationMs
  };
}

async function postJson(
  url: string,
  body: object,
  request: ChatRequest,
  fetchImpl: FetchImpl
): Promise<{ response: Response; guard: RequestGuard }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (request.apiKey) {
    headers.Authorization = `Bearer ${request.apiKey}`;
  }
  try {
    return await openRequest(
      url,
      { method: 'POST', headers, body: JSON.stringify(body) },
      request.timeoutMs,
      request.signal,
      fetchImpl
    );
  } catch (error) {
    if (error instanceof HttpError && error.status === 400 && request.tools.length > 0) {
      throw new ToolRequestRejectedError(request.modelId, error);
    }
    throw error;
  }
}

/**
 * Owns one HTTP request from send until its body is fully read. Cancellation
 * and the timeout stay active while the response streams; the timeout is an
 * inactivity timeout, restarted whenever data arrives.
 */
export class RequestGuard {
  readonly controller = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly onAbort = () => this.controller.abort(new Error('Request cancelled'));

  constructor(
    private readonly url: string,
    private readonly timeoutMs: number,
    private readonly signal: AbortSignal | undefined
  ) {
    if (signal?.aborted) {
      throw new Error('Request cancelled');
    }
    signal?.addEventListener('abort', this.onAbort);
    this.touch();
  }

  touch(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(
      () => this.controller.abort(new Error(`Timed out: no data from ${this.url} for ${this.timeoutMs} ms`)),
      this.timeoutMs
    );
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.signal?.removeEventListener('abort', this.onAbort);
  }
}

async function openRequest(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  fetchImpl: FetchImpl
): Promise<{ response: Response; guard: RequestGuard }> {
  const guard = new RequestGuard(url, timeoutMs, signal);
  try {
    // Redirects are refused: following one would send the prompt to a server the user never approved.
    const response = await fetchImpl(url, { ...init, redirect: 'error', signal: guard.controller.signal });
    if (!response.ok) {
      const body = await readCappedText(response, MAX_ERROR_BODY_CHARS);
      throw new HttpError(url, response.status, response.statusText, body.truncated ? `${body.text}…` : body.text);
    }
    return { response, guard };
  } catch (error) {
    guard.dispose();
    throw guard.controller.signal.aborted ? guard.controller.signal.reason ?? error : error;
  }
}

/** GET/POST a small JSON document with cancellation and timeout covering the body. */
export async function fetchJson<T>(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  fetchImpl: FetchImpl = fetch
): Promise<T> {
  const { response, guard } = await openRequest(url, init, timeoutMs, signal, fetchImpl);
  try {
    const body = await readCappedText(response, MAX_JSON_CHARS);
    if (body.truncated) {
      throw new Error(`${url} returned more than ${MAX_JSON_CHARS} characters; refusing to parse it.`);
    }
    return JSON.parse(body.text) as T;
  } catch (error) {
    throw guard.controller.signal.aborted ? guard.controller.signal.reason ?? error : error;
  } finally {
    guard.dispose();
  }
}

interface OllamaChunk {
  error?: string;
  done?: boolean;
  prompt_eval_count?: unknown;
  eval_count?: unknown;
  prompt_eval_duration?: unknown;
  eval_duration?: unknown;
  message?: {
    content?: string;
    tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: object | string } }>;
  };
}

let callCounter = 0;
function newCallId(prefix: string): string {
  callCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${callCounter}`;
}

function reportOllamaMessage(chunk: OllamaChunk, sink: ChatSink): void {
  if (chunk.error) {
    throw new Error(`Ollama error: ${chunk.error}`);
  }
  if (chunk.done && (chunk.prompt_eval_count !== undefined || chunk.eval_count !== undefined)) {
    const nanos = (value: unknown) => (num(value) === undefined ? undefined : (value as number) / 1e6);
    sink.usage?.({
      promptTokens: num(chunk.prompt_eval_count),
      completionTokens: num(chunk.eval_count),
      promptMs: nanos(chunk.prompt_eval_duration),
      generationMs: nanos(chunk.eval_duration)
    });
  }
  const message = chunk.message;
  if (!message) {
    return;
  }
  if (message.content) {
    sink.text(message.content);
  }
  for (const call of message.tool_calls || []) {
    const name = call.function?.name;
    if (name) {
      sink.toolCall(call.id || newCallId('ollama-call'), name, parseArguments(call.function?.arguments));
    }
  }
}

interface OpenAiToolDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string | object };
}

class OpenAiToolCallAccumulator {
  private readonly calls = new Map<number, { id?: string; name: string; args: string }>();

  add(deltas: OpenAiToolDelta[] | undefined): void {
    for (const [position, delta] of (deltas || []).entries()) {
      const index = delta.index ?? position;
      const current = this.calls.get(index) || { name: '', args: '' };
      if (delta.id) {
        current.id = delta.id;
      }
      if (delta.function?.name) {
        current.name = delta.function.name;
      }
      const args = delta.function?.arguments;
      if (args) {
        current.args += typeof args === 'string' ? args : JSON.stringify(args);
      }
      this.calls.set(index, current);
    }
  }

  flush(sink: ChatSink): void {
    for (const [, call] of [...this.calls.entries()].sort((a, b) => a[0] - b[0])) {
      if (call.name) {
        sink.toolCall(call.id || newCallId('call'), call.name, parseArguments(call.args));
      }
    }
    this.calls.clear();
  }
}

export function parseArguments(value: object | string | undefined): object {
  if (!value) {
    return {};
  }
  if (typeof value !== 'string') {
    return value;
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as object) : {};
  } catch {
    return {};
  }
}

/** Reads at most `max` characters of a body, then stops reading. */
async function readCappedText(response: Response, max: number): Promise<{ text: string; truncated: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) {
    return { text: '', truncated: false };
  }
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return { text: text + decoder.decode(), truncated: false };
    }
    text += decoder.decode(value, { stream: true });
    if (text.length > max) {
      await reader.cancel().catch(() => undefined);
      return { text: text.slice(0, max), truncated: true };
    }
  }
}

async function readSse(response: Response, guard: RequestGuard, onData: (data: string) => void): Promise<void> {
  await readLines(response, guard, (line) => {
    if (line.startsWith('data:')) {
      const data = line.slice(5).trim();
      if (data) {
        onData(data);
      }
    }
  });
}

async function readNdjson<T>(response: Response, guard: RequestGuard, onChunk: (chunk: T) => void): Promise<void> {
  await readLines(response, guard, (line) => onChunk(JSON.parse(line) as T));
}

async function readLines(response: Response, guard: RequestGuard, onLine: (line: string) => void): Promise<void> {
  try {
    await readLinesUnguarded(response, guard, onLine);
  } catch (error) {
    // Report why the stream stopped (cancelled / timed out) rather than a generic abort error.
    throw guard.controller.signal.aborted ? guard.controller.signal.reason ?? error : error;
  } finally {
    guard.dispose();
  }
}

async function readLinesUnguarded(response: Response, guard: RequestGuard, onLine: (line: string) => void): Promise<void> {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error('Response body was empty.');
  }
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    guard.touch();
    buffer += decoder.decode(value, { stream: true });
    let newline = buffer.indexOf('\n');
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) {
        onLine(line);
      }
      newline = buffer.indexOf('\n');
    }
    if (buffer.length > MAX_LINE_CHARS) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`The server sent a line too long to be a chat stream chunk (over ${MAX_LINE_CHARS} characters).`);
    }
  }
  const trailing = (buffer + decoder.decode()).trim();
  if (trailing) {
    onLine(trailing);
  }
}
