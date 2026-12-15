// A scripted stand-in for a local model server, used by `npm run e2e:fake`
// and in CI on every OS. It speaks the same HTTP APIs as Ollama, LM Studio,
// llama.cpp and generic OpenAI-compatible servers, checks that each request
// is well formed (tools present, tool results correlated, argument types
// right for that API), and plays the agent in the e2e task: read math.js,
// write the fix, run the test, then summarise. A request it cannot accept is
// answered with HTTP 400 and recorded as a violation, so the e2e run fails.
// No `vscode` imports: also driven directly by unit tests.

import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

export type FakeKind = 'ollama' | 'lmstudio' | 'openai' | 'llamacpp';

export const FAKE_MODEL = 'fake-agent';

export interface FakeServer {
  url: string;
  kind: FakeKind;
  /** Problems found in requests; empty when every request was well formed. */
  violations: string[];
  /** Chat requests served. */
  chats: number;
  close(): Promise<void>;
}

interface Call {
  name: string;
  args: Record<string, unknown>;
}

/** What the scripted agent does next, given the tool results so far. */
export function nextStep(history: Array<{ call: Call; result: string }>, hasImage: boolean): { text: string } | { call: Call } {
  if (hasImage) {
    return { text: 'Red' };
  }
  const last = history[history.length - 1];
  if (!last) {
    return { call: { name: 'read_file', args: { path: 'math.js' } } };
  }
  switch (last.call.name) {
    case 'read_file':
      return { call: { name: 'write_file', args: { path: 'math.js', content: last.result.replace('a - b', 'a + b') } } };
    case 'write_file':
      return { call: { name: 'run_in_terminal', args: { command: 'node test.js' } } };
    default:
      return { text: last.result.includes('PASS') ? 'Fixed add() in math.js; node test.js prints PASS.' : 'The test still fails.' };
  }
}

const EXPECTED_TOOLS = ['read_file', 'write_file', 'run_in_terminal'];
const PNG_BASE64_PREFIX = 'iVBORw0KGgo';

export async function startFakeServer(kind: FakeKind): Promise<FakeServer> {
  const state = { violations: [] as string[], chats: 0 };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      try {
        route(kind, state, req.method ?? 'GET', new URL(req.url ?? '/', 'http://x').pathname, body, res);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        state.violations.push(message);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: message }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    kind,
    violations: state.violations,
    get chats() {
      return state.chats;
    },
    close: () => new Promise((resolve) => server.close(() => resolve()))
  };
}

function json(res: http.ServerResponse, value: unknown): void {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(value));
}

function route(kind: FakeKind, state: { violations: string[]; chats: number }, method: string, path: string, body: string, res: http.ServerResponse): void {
  const key = `${method} ${path}`;
  if (kind === 'ollama') {
    if (key === 'GET /api/tags') {
      return json(res, { models: [{ name: FAKE_MODEL, digest: 'fake1', modified_at: '2026-12-15T00:00:00Z' }] });
    }
    if (key === 'POST /api/show') {
      return json(res, { capabilities: ['completion', 'tools', 'vision'], model_info: { 'general.architecture': 'fake', 'fake.context_length': 32768 } });
    }
    if (key === 'POST /api/chat') {
      state.chats += 1;
      return ollamaChat(JSON.parse(body), res);
    }
  } else {
    if (kind === 'lmstudio' && key === 'GET /api/v1/models') {
      return json(res, {
        models: [{ key: FAKE_MODEL, type: 'llm', capabilities: { trained_for_tool_use: true, vision: true }, loaded_instances: [{ config: { context_length: 32768 } }] }]
      });
    }
    if (key === 'GET /v1/models') {
      return json(res, { data: [{ id: FAKE_MODEL, meta: { n_ctx_train: 131072, n_ctx: 32768 }, architecture: { input_modalities: ['text', 'image'] } }] });
    }
    if (kind === 'llamacpp' && key === 'GET /props') {
      return json(res, { default_generation_settings: { n_ctx: 32768 }, modalities: { vision: true }, chat_template_caps: { supports_tool_calls: true } });
    }
    if (key === 'POST /v1/chat/completions') {
      state.chats += 1;
      return openAiChat(kind, JSON.parse(body), res);
    }
  }
  res.writeHead(404);
  res.end('not found');
}

function checkTools(tools: unknown, required: boolean): void {
  const names = Array.isArray(tools) ? tools.map((tool) => (tool as { function?: { name?: string } }).function?.name) : [];
  if (required && !EXPECTED_TOOLS.every((name) => names.includes(name))) {
    throw new Error(`Tools missing from the request: got [${names.join(', ')}]`);
  }
}

interface OllamaMessage {
  role: string;
  content?: string;
  images?: string[];
  tool_calls?: Array<{ function?: { name?: string; arguments?: unknown } }>;
  tool_name?: string;
}

function ollamaChat(request: { model?: string; messages?: OllamaMessage[]; tools?: unknown; stream?: boolean; options?: { num_ctx?: number } }, res: http.ServerResponse): void {
  const messages = request.messages ?? [];
  const hasImage = messages.some((message) => message.images?.some((image) => image.startsWith(PNG_BASE64_PREFIX)));
  checkTools(request.tools, !hasImage);
  if (!request.options?.num_ctx) {
    throw new Error('Ollama request without options.num_ctx: the prompt would be cut to the default context');
  }
  const history: Array<{ call: Call; result: string }> = [];
  const pending: Call[] = [];
  for (const message of messages) {
    for (const toolCall of message.tool_calls ?? []) {
      const args = toolCall.function?.arguments;
      if (typeof args !== 'object' || args === null) {
        throw new Error('Ollama tool call arguments must be an object');
      }
      pending.push({ name: String(toolCall.function?.name), args: args as Record<string, unknown> });
    }
    if (message.role === 'tool') {
      const call = pending.shift();
      if (!call || message.tool_name !== call.name) {
        throw new Error(`Ollama tool result for "${message.tool_name}" does not match the pending call "${call?.name}"`);
      }
      history.push({ call, result: message.content ?? '' });
    }
  }
  const step = nextStep(history, hasImage);
  const chunks: object[] = [];
  if ('text' in step) {
    chunks.push({ model: FAKE_MODEL, message: { role: 'assistant', content: step.text }, done: false });
  } else {
    chunks.push({ model: FAKE_MODEL, message: { role: 'assistant', content: '', tool_calls: [{ function: { name: step.call.name, arguments: step.call.args } }] }, done: false });
  }
  chunks.push({ model: FAKE_MODEL, message: { role: 'assistant', content: '' }, done: true, prompt_eval_count: 900, eval_count: 30, prompt_eval_duration: 2e8, eval_duration: 6e8 });
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
  res.end(chunks.map((chunk) => JSON.stringify(chunk)).join('\n') + '\n');
}

interface OpenAiMessage {
  role: string;
  content?: string | null | Array<{ type: string; text?: string; image_url?: { url?: string } }>;
  tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: unknown } }>;
  tool_call_id?: string;
}

function openAiChat(
  kind: FakeKind,
  request: { messages?: OpenAiMessage[]; tools?: unknown; stream_options?: unknown; stream?: boolean },
  res: http.ServerResponse
): void {
  const messages = request.messages ?? [];
  const hasImage = messages.some(
    (message) => Array.isArray(message.content) && message.content.some((part) => part.image_url?.url?.startsWith(`data:image/png;base64,${PNG_BASE64_PREFIX}`))
  );
  checkTools(request.tools, !hasImage);
  if (kind === 'openai' && request.stream_options !== undefined) {
    throw new Error('stream_options sent to a generic OpenAI-compatible server, which may reject it');
  }
  const history: Array<{ call: Call; result: string }> = [];
  const calls = new Map<string, Call>();
  for (const message of messages) {
    for (const toolCall of message.tool_calls ?? []) {
      const args = toolCall.function?.arguments;
      if (typeof args !== 'string') {
        throw new Error('OpenAI tool call arguments must be a JSON string');
      }
      calls.set(String(toolCall.id), { name: String(toolCall.function?.name), args: JSON.parse(args) as Record<string, unknown> });
    }
    if (message.role === 'tool') {
      const call = calls.get(String(message.tool_call_id));
      if (!call) {
        throw new Error(`Tool result with unknown tool_call_id "${message.tool_call_id}"`);
      }
      history.push({ call, result: typeof message.content === 'string' ? message.content : '' });
    }
  }
  const step = nextStep(history, hasImage);
  const events: object[] = [];
  const choice = (delta: object, finish?: string) => ({ id: 'c', object: 'chat.completion.chunk', model: FAKE_MODEL, choices: [{ index: 0, delta, finish_reason: finish ?? null }] });
  if ('text' in step) {
    events.push(choice({ role: 'assistant', content: step.text }), choice({}, 'stop'));
  } else if (kind === 'openai') {
    // Exercise the text fallback: some models write tool calls as text.
    events.push(choice({ role: 'assistant', content: `<tool_call>${JSON.stringify({ name: step.call.name, arguments: step.call.args })}</tool_call>` }), choice({}, 'stop'));
  } else {
    const id = `call_${history.length + 1}`;
    const args = JSON.stringify(step.call.args);
    events.push(
      choice({ role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name: step.call.name, arguments: '' } }] }),
      choice({ tool_calls: [{ index: 0, function: { arguments: args.slice(0, 10) } }] }),
      choice({ tool_calls: [{ index: 0, function: { arguments: args.slice(10) } }] }),
      choice({}, 'tool_calls')
    );
  }
  if (request.stream_options) {
    events.push({ id: 'c', object: 'chat.completion.chunk', model: FAKE_MODEL, choices: [], usage: { prompt_tokens: 900, completion_tokens: 30, total_tokens: 930 } });
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n');
}
