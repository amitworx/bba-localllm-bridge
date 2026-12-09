import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { ChatRequest, ChatSink, ToolRequestRejectedError, runOllamaChat, runOpenAiChat } from '../backends/chat';

interface Recorded {
  url: string;
  body: Record<string, unknown>;
}

function fakeFetch(responses: Array<{ status: number; body: string }>, calls: Recorded[]): typeof fetch {
  return (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
    const next = responses.shift();
    if (!next) {
      throw new Error('unexpected extra request');
    }
    return new Response(next.body, { status: next.status, statusText: next.status === 200 ? 'OK' : 'Bad Request' });
  }) as typeof fetch;
}

function recorder(): ChatSink & { texts: string[]; calls: Array<{ id: string; name: string; input: object }> } {
  const texts: string[] = [];
  const calls: Array<{ id: string; name: string; input: object }> = [];
  return {
    texts,
    calls,
    text: (value) => texts.push(value),
    toolCall: (id, name, input) => calls.push({ id, name, input })
  };
}

function sse(...events: object[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n';
}

const tool = { name: 'read_file', description: 'Read a file', inputSchema: { type: 'object', properties: {} } };

function request(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    baseUrl: 'http://local',
    modelId: 'm',
    messages: [{ role: 'user', parts: [{ kind: 'text', text: 'hi' }] }],
    tools: [tool],
    toolMode: 'auto',
    timeoutMs: 5000,
    ...overrides
  };
}

test('OpenAI: a 400 on a tool-enabled request is surfaced, never retried without tools', async () => {
  const calls: Recorded[] = [];
  const fetchImpl = fakeFetch([{ status: 400, body: '{"error":"bad tools"}' }], calls);
  await assert.rejects(runOpenAiChat(request(), recorder(), fetchImpl), (error: unknown) => {
    assert.ok(error instanceof ToolRequestRejectedError);
    assert.match(error.message, /m/);
    assert.match(error.message, /bad tools/);
    return true;
  });
  assert.equal(calls.length, 1);
});

test('Ollama: a 400 on a tool-enabled request is surfaced, never retried without tools', async () => {
  const calls: Recorded[] = [];
  const fetchImpl = fakeFetch([{ status: 400, body: '{"error":"m does not support tools"}' }], calls);
  await assert.rejects(runOllamaChat(request(), recorder(), fetchImpl), ToolRequestRejectedError);
  assert.equal(calls.length, 1);
});

test('OpenAI: streamed tool-call deltas are assembled, and tool requests are streamed', async () => {
  const calls: Recorded[] = [];
  const body = sse(
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'read_file', arguments: '' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"pa' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.ts"}' } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] }
  );
  const sink = recorder();
  await runOpenAiChat(request(), sink, fakeFetch([{ status: 200, body }], calls));
  assert.equal(calls[0].body.stream, true);
  assert.deepEqual(sink.calls, [{ id: 'c1', name: 'read_file', input: { path: 'a.ts' } }]);
  assert.equal(calls[0].url, 'http://local/v1/chat/completions');
  assert.equal((calls[0].body.tools as unknown[]).length, 1);
  assert.equal(calls[0].body.tool_choice, 'auto');
});

test('Ollama: streamed text and tool calls reach the sink, and tool requests are streamed', async () => {
  const calls: Recorded[] = [];
  const body = [
    { message: { content: 'Reading ' }, done: false },
    { message: { content: 'it.' }, done: false },
    { message: { content: '', tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.ts' } } }] }, done: false },
    { message: { content: '' }, done: true }
  ]
    .map((line) => JSON.stringify(line))
    .join('\n');
  const sink = recorder();
  await runOllamaChat(request(), sink, fakeFetch([{ status: 200, body }], calls));
  assert.equal(calls[0].body.stream, true);
  assert.equal(sink.texts.join(''), 'Reading it.');
  assert.equal(sink.calls.length, 1);
  assert.equal(sink.calls[0].name, 'read_file');
  assert.deepEqual(sink.calls[0].input, { path: 'a.ts' });
  assert.ok(sink.calls[0].id);
});

test('Ollama: numCtx is sent as options.num_ctx', async () => {
  const calls: Recorded[] = [];
  const reply = { message: { content: 'ok' }, done: true };
  await runOllamaChat(request({ numCtx: 32768 }), recorder(), fakeFetch([{ status: 200, body: JSON.stringify(reply) }], calls));
  assert.deepEqual(calls[0].body.options, { num_ctx: 32768 });
});

test('Ollama: a tool call written as text is converted to a real tool call', async () => {
  const calls: Recorded[] = [];
  const reply = { message: { content: '<tool_call>{"name":"read_file","arguments":{"path":"a.ts"}}</tool_call>' }, done: true };
  const sink = recorder();
  await runOllamaChat(request(), sink, fakeFetch([{ status: 200, body: JSON.stringify(reply) }], calls));
  assert.deepEqual(sink.calls.map((c) => [c.name, c.input]), [['read_file', { path: 'a.ts' }]]);
  assert.equal(sink.texts.join(''), '');
});

test('OpenAI: a tool call written as text is converted when tools were offered', async () => {
  const calls: Recorded[] = [];
  const body = sse(
    { choices: [{ delta: { content: '{"name": "read_file", ' } }] },
    { choices: [{ delta: { content: '"arguments": {"path": "b"}}' } }] }
  );
  const sink = recorder();
  await runOpenAiChat(request(), sink, fakeFetch([{ status: 200, body }], calls));
  assert.deepEqual(sink.calls.map((c) => [c.name, c.input]), [['read_file', { path: 'b' }]]);
});

test('text is not parsed for tool calls when no tools were offered', async () => {
  const calls: Recorded[] = [];
  const text = '<tool_call>{"name":"read_file","arguments":{}}</tool_call>';
  const body = `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`;
  const sink = recorder();
  await runOpenAiChat(request({ tools: [] }), sink, fakeFetch([{ status: 200, body }], calls));
  assert.equal(sink.texts.join(''), text);
  assert.equal(sink.calls.length, 0);
});

test('a 400 without tools is a plain HTTP error', async () => {
  const calls: Recorded[] = [];
  const fetchImpl = fakeFetch([{ status: 400, body: 'nope' }], calls);
  await assert.rejects(runOpenAiChat(request({ tools: [] }), recorder(), fetchImpl), (error: unknown) => {
    assert.ok(!(error instanceof ToolRequestRejectedError));
    return true;
  });
});
