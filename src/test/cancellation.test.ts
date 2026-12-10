import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { ChatRequest, runOllamaChat, runOpenAiChat } from '../backends/chat';

const encoder = new TextEncoder();

/**
 * A fetch double that behaves like real fetch: the body is a stream fed by
 * `script`, and aborting init.signal errors the body (and the pending request).
 */
function streamingFetch(script: (push: (line: string) => void, close: () => void) => void, calls: { count: number }) {
  return (async (_url: string, init?: RequestInit) => {
    calls.count += 1;
    const signal = init?.signal;
    if (signal?.aborted) {
      throw signal.reason ?? new Error('aborted');
    }
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      }
    });
    signal?.addEventListener('abort', () => {
      try {
        controller.error(signal.reason ?? new Error('aborted'));
      } catch {
        // already closed
      }
    });
    script(
      (line) => controller.enqueue(encoder.encode(line)),
      () => controller.close()
    );
    return new Response(body, { status: 200 });
  }) as typeof fetch;
}

function request(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    baseUrl: 'http://local',
    modelId: 'm',
    messages: [{ role: 'user', parts: [{ kind: 'text', text: 'hi' }] }],
    tools: [],
    toolMode: 'auto',
    timeoutMs: 5000,
    ...overrides
  };
}

const ollamaLine = (content: string) => JSON.stringify({ message: { content }, done: false }) + '\n';

function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`still running after ${ms}ms`)), ms))
  ]);
}

test('cancelled before sending: no request is made', async () => {
  const calls = { count: 0 };
  const abort = new AbortController();
  abort.abort();
  const fetchImpl = streamingFetch((push, close) => {
    push(ollamaLine('x'));
    close();
  }, calls);
  await assert.rejects(runOllamaChat(request({ signal: abort.signal }), { text: () => undefined, toolCall: () => undefined }, fetchImpl), /cancel/i);
  assert.equal(calls.count, 0);
});

for (const [name, run, line] of [
  ['Ollama', runOllamaChat, ollamaLine('first ')],
  ['OpenAI', runOpenAiChat, `data: ${JSON.stringify({ choices: [{ delta: { content: 'first ' } }] })}\n\n`]
] as const) {
  test(`${name}: cancelling during streaming stops the request promptly`, async () => {
    const calls = { count: 0 };
    const abort = new AbortController();
    const texts: string[] = [];
    const fetchImpl = streamingFetch((push) => {
      push(line);
      // ...then the server stalls forever.
    }, calls);
    const running = run(request({ signal: abort.signal }), { text: (t) => texts.push(t), toolCall: () => undefined }, fetchImpl);
    setTimeout(() => abort.abort(), 50);
    await assert.rejects(withDeadline(running, 1000), /cancel/i);
    assert.deepEqual(texts, ['first ']);
  });
}

test('a stream that stalls longer than the timeout fails instead of hanging', async () => {
  const calls = { count: 0 };
  const fetchImpl = streamingFetch((push) => push(ollamaLine('partial')), calls);
  await assert.rejects(
    withDeadline(runOllamaChat(request({ timeoutMs: 100 }), { text: () => undefined, toolCall: () => undefined }, fetchImpl), 2000),
    /timed out/i
  );
});

test('a slow but steady stream longer than the timeout still completes (timeout is per gap, not total)', async () => {
  const calls = { count: 0 };
  const texts: string[] = [];
  const fetchImpl = streamingFetch((push, close) => {
    let sent = 0;
    const timer = setInterval(() => {
      push(ollamaLine(`${sent}`));
      sent += 1;
      if (sent === 6) {
        clearInterval(timer);
        close();
      }
    }, 40);
  }, calls);
  await withDeadline(runOllamaChat(request({ timeoutMs: 100 }), { text: (t) => texts.push(t), toolCall: () => undefined }, fetchImpl), 2000);
  assert.equal(texts.join(''), '012345');
});
