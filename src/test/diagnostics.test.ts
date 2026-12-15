import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { estimateRequestTokens } from '../protocol/tokens';
import { applyToolFilter, describeRequest } from '../protocol/diagnostics';

const tools = [
  { name: 'read_file', description: 'Read', inputSchema: { type: 'object' } },
  { name: 'run_in_terminal', description: 'Run', inputSchema: { type: 'object' } }
];

test('tool filter: empty filter leaves tools unchanged', () => {
  assert.equal(applyToolFilter(tools, []), tools);
});

test('tool filter: keeps only exact names, preserving schemas', () => {
  assert.deepEqual(applyToolFilter(tools, ['read_file']), [tools[0]]);
});

test('tool filter: a filter that matches nothing fails instead of silently removing tools', () => {
  assert.throws(() => applyToolFilter(tools, ['readFile']), /matched none/);
});

test('tool filter: does not apply to requests without tools (Ask mode)', () => {
  assert.deepEqual(applyToolFilter([], ['read_file']), []);
});

test('request description contains sizes and tool names but never prompt or file content', () => {
  const secret = 'TOP-SECRET-FILE-CONTENT';
  const info = describeRequest({
    provider: 'ollama',
    modelId: 'qwen3:8b',
    messages: [{ role: 'user', parts: [{ kind: 'text', text: secret }] }],
    offeredToolCount: 2,
    tools: [tools[0]],
    toolMode: 'auto',
    numCtx: 32768
  });
  assert.equal(info.sentToolCount, 1);
  assert.deepEqual(info.sentToolNames, ['read_file']);
  assert.equal(info.offeredToolCount, 2);
  assert.equal(info.messageCount, 1);
  assert.ok(info.messageBytes >= secret.length);
  assert.ok(info.estimatedInputTokens > 0);
  assert.equal(info.estimateExceedsContext, false);
  assert.ok(!JSON.stringify(info).includes(secret));
});

test('the input estimate uses the token estimator, so an attached image is not counted by its base64 size', () => {
  const info = describeRequest({
    provider: 'ollama',
    modelId: 'm',
    messages: [{ role: 'user', parts: [{ kind: 'image', mimeType: 'image/png', data: 'A'.repeat(400_000) }] }],
    offeredToolCount: 0,
    tools: [],
    toolMode: 'auto',
    numCtx: 32768
  });
  assert.equal(info.estimatedInputTokens, estimateRequestTokens(info.messageCount ? [{ role: 'user', parts: [{ kind: 'image', mimeType: 'image/png', data: 'A' }] }] : [], []));
  assert.equal(info.estimateExceedsContext, false);
});
