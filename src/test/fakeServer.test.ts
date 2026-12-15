// Drives the scripted fake server through each provider adapter, without
// VS Code: the full read / write / run loop must round-trip on every API.
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { FAKE_MODEL, FakeKind, startFakeServer } from '../e2e/fakeServer';
import { providerFor } from '../backends/providers';
import type { NeutralMessage } from '../protocol/messages';

const tools = ['read_file', 'write_file', 'run_in_terminal'].map((name) => ({ name, description: name, inputSchema: { type: 'object' } }));

for (const kind of ['ollama', 'lmstudio', 'openai', 'llamacpp'] as FakeKind[]) {
  test(`fake ${kind} server: discovery and a full agent loop through the adapter`, async () => {
    const server = await startFakeServer(kind);
    try {
      const adapter = providerFor(kind);
      const [model] = await adapter.listModels({ baseUrl: server.url, timeoutMs: 5000 });
      assert.equal(model.id, FAKE_MODEL);

      let file = 'function add(a, b) {\n  return a - b;\n}\n';
      const messages: NeutralMessage[] = [{ role: 'user', parts: [{ kind: 'text', text: 'fix it' }] }];
      const names: string[] = [];
      let finalText = '';
      for (let step = 0; step < 6; step += 1) {
        const calls: Array<{ id: string; name: string; input: Record<string, unknown> }> = [];
        let text = '';
        await adapter.chat(
          { baseUrl: server.url, modelId: model.id, messages, tools, toolMode: 'auto', timeoutMs: 5000, numCtx: 32768 },
          { text: (value) => (text += value), toolCall: (id, name, input) => calls.push({ id, name, input: input as Record<string, unknown> }) }
        );
        if (!calls.length) {
          finalText = text;
          break;
        }
        messages.push({ role: 'assistant', parts: calls.map((call) => ({ kind: 'toolCall' as const, callId: call.id, name: call.name, input: call.input })) });
        for (const call of calls) {
          names.push(call.name);
          const result = call.name === 'read_file' ? file : call.name === 'write_file' ? ((file = String(call.input.content)), 'Wrote math.js') : file.includes('a + b') ? 'PASS' : 'FAIL';
          messages.push({ role: 'user', parts: [{ kind: 'toolResult', callId: call.id, content: result }] });
        }
      }
      assert.deepEqual(names, ['read_file', 'write_file', 'run_in_terminal']);
      assert.match(finalText, /PASS/);
      assert.deepEqual(server.violations, []);
    } finally {
      await server.close();
    }
  });
}

test('fake server rejects a tool result that does not match the call (OpenAI tool_call_id)', async () => {
  const server = await startFakeServer('lmstudio');
  try {
    await assert.rejects(
      providerFor('lmstudio').chat(
        {
          baseUrl: server.url,
          modelId: FAKE_MODEL,
          messages: [
            { role: 'assistant', parts: [{ kind: 'toolCall', callId: 'a', name: 'read_file', input: {} }] },
            { role: 'user', parts: [{ kind: 'toolResult', callId: 'b', content: 'x' }] }
          ],
          tools,
          toolMode: 'auto',
          timeoutMs: 5000
        },
        { text: () => undefined, toolCall: () => undefined }
      ),
      /unknown tool_call_id/
    );
    assert.equal(server.violations.length, 1);
  } finally {
    await server.close();
  }
});
