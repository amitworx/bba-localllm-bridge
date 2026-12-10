import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { TextToolCallParser } from '../protocol/textToolCalls';

const tools = new Set(['read_file', 'run_in_terminal']);

function run(chunks: string[]) {
  const texts: string[] = [];
  const calls: Array<{ name: string; input: object }> = [];
  const parser = new TextToolCallParser(tools, {
    text: (value) => texts.push(value),
    toolCall: (_id, name, input) => calls.push({ name, input })
  });
  for (const chunk of chunks) {
    parser.push(chunk);
  }
  parser.end();
  return { text: texts.join(''), calls };
}

function splitEvery(value: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < value.length; i += size) {
    out.push(value.slice(i, i + size));
  }
  return out;
}

test('plain text streams through unchanged', () => {
  const result = run(['Hello ', 'world. Use <b>bold</b> < 3']);
  assert.equal(result.text, 'Hello world. Use <b>bold</b> < 3');
  assert.deepEqual(result.calls, []);
});

test('Hermes/Qwen <tool_call> JSON block, split across tiny chunks', () => {
  const message = 'Let me look.\n<tool_call>\n{"name": "read_file", "arguments": {"path": "src/a.ts"}}\n</tool_call>';
  const result = run(splitEvery(message, 3));
  assert.equal(result.text.trim(), 'Let me look.');
  assert.deepEqual(run(splitEvery('<tool_call>{"name":"read_file","arguments":{}}</tool_call>', 1)).calls.length, 1);
  assert.deepEqual(result.calls, [{ name: 'read_file', input: { path: 'src/a.ts' } }]);
});

test('several <tool_call> blocks in one message', () => {
  const result = run([
    '<tool_call>{"name":"read_file","arguments":{"path":"a"}}</tool_call>\n<tool_call>{"name":"read_file","arguments":{"path":"b"}}</tool_call>'
  ]);
  assert.deepEqual(
    result.calls.map((call) => call.input),
    [{ path: 'a' }, { path: 'b' }]
  );
});

test('Qwen3-Coder XML function format', () => {
  const message =
    '<tool_call>\n<function=run_in_terminal>\n<parameter=command>\nnpm test\n</parameter>\n<parameter=isBackground>\nfalse\n</parameter>\n</function>\n</tool_call>';
  const result = run(splitEvery(message, 5));
  assert.deepEqual(result.calls, [{ name: 'run_in_terminal', input: { command: 'npm test', isBackground: false } }]);
  assert.equal(result.text.trim(), '');
});

test('whole reply is a bare JSON tool call (llama style with "parameters")', () => {
  const result = run(['{"name": "read_file", ', '"parameters": {"path": "x.ts"}}']);
  assert.deepEqual(result.calls, [{ name: 'read_file', input: { path: 'x.ts' } }]);
  assert.equal(result.text, '');
});

test('fenced JSON tool call', () => {
  const result = run(['```json\n{"name": "read_file", "arguments": {"path": "y"}}\n```']);
  assert.deepEqual(result.calls, [{ name: 'read_file', input: { path: 'y' } }]);
});

test('Mistral [TOOL_CALLS] array', () => {
  const result = run(['[TOOL_CALLS][{"name": "read_file", "arguments": {"path": "z"}}]']);
  assert.deepEqual(result.calls, [{ name: 'read_file', input: { path: 'z' } }]);
});

test('arguments given as a JSON string are decoded', () => {
  const result = run(['<tool_call>{"name":"read_file","arguments":"{\\"path\\":\\"q\\"}"}</tool_call>']);
  assert.deepEqual(result.calls, [{ name: 'read_file', input: { path: 'q' } }]);
});

test('a reply that is one JSON call inside an arbitrary wrapper tag (seen live: qwen2.5-coder in LM Studio)', () => {
  const message = '<xml>\n    {"name": "read_file", "arguments": {"path": "src/app.ts"}}\n</xml>';
  for (const size of [1, 2, 7]) {
    const result = run(splitEvery(message, size));
    assert.deepEqual(result.calls, [{ name: 'read_file', input: { path: 'src/app.ts' } }]);
    assert.equal(result.text, '');
  }
});

test('several JSON calls separated by code fences (seen live: qwen2.5-coder in LM Studio)', () => {
  const a = '{"name": "read_file", "arguments": {"path": "a"}}';
  const b = '{"name": "run_in_terminal", "arguments": {"command": "node test.js"}}';
  for (const message of [`${a}\n\`\`\`\n${b}\n\`\`\``, `\`\`\`json\n${a}\n\`\`\`\n\`\`\`json\n${b}\n\`\`\``, `${a}\n${b}`]) {
    const result = run(splitEvery(message, 4));
    assert.deepEqual(
      result.calls.map((call) => call.name),
      ['read_file', 'run_in_terminal'],
      message
    );
    assert.equal(result.text, '');
  }
});

test('prose followed by a fenced JSON call keeps the prose and runs the call (seen live: qwen2.5-coder)', () => {
  const message =
    'The bug is in `add`. Let me fix it.\n\n```javascript\n{"name": "read_file", "arguments": {"path": "math.js"}}\n```\n\nThen I will test.';
  const result = run(splitEvery(message, 5));
  assert.deepEqual(result.calls, [{ name: 'read_file', input: { path: 'math.js' } }]);
  assert.equal(result.text, 'The bug is in `add`. Let me fix it.\n\nThen I will test.');
});

test('a fenced code block that is ordinary code stays as text', () => {
  const message = 'Here:\n```js\nconst x = { name: 1 };\n```';
  const result = run([message]);
  assert.equal(result.text, message);
  assert.deepEqual(result.calls, []);
});

test('JSON calls mixed with prose are left as text', () => {
  const message = 'You could run {"name": "read_file", "arguments": {"path": "a"}} to see it.';
  const result = run([message]);
  assert.deepEqual(result.calls, []);
  assert.equal(result.text, message);
});

test('a reply that starts with an HTML tag but is not a call is kept as text', () => {
  const html = '<div>Use the read_file tool.</div>';
  const result = run(splitEvery(html, 4));
  assert.equal(result.text, html);
  assert.deepEqual(result.calls, []);
});

test('JSON that is not a call to a known tool is kept as text', () => {
  const json = '{"name": "Alice", "age": 3}';
  const result = run([json]);
  assert.equal(result.text, json);
  assert.deepEqual(result.calls, []);
});

test('unknown tool inside <tool_call> is kept as text, not dropped', () => {
  const block = '<tool_call>{"name":"delete_everything","arguments":{}}</tool_call>';
  const result = run([block]);
  assert.equal(result.text, block);
  assert.deepEqual(result.calls, []);
});

test('an empty dangling <tool_call> marker at the end is dropped (seen live from qwen3-coder)', () => {
  const result = run(['Done, the test passes.', '<tool_call>']);
  assert.equal(result.text, 'Done, the test passes.');
  assert.deepEqual(result.calls, []);
});

test('unterminated <tool_call> with valid JSON still becomes a call', () => {
  const result = run(['<tool_call>\n{"name":"read_file","arguments":{"path":"a"}}']);
  assert.deepEqual(result.calls, [{ name: 'read_file', input: { path: 'a' } }]);
});
