import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { NeutralMessage, toOllamaMessages, toOpenAiMessages } from '../protocol/messages';

const toolLoop: NeutralMessage[] = [
  { role: 'system', parts: [{ kind: 'text', text: 'You are a coding agent.' }] },
  { role: 'user', parts: [{ kind: 'text', text: 'Read src/app.ts' }] },
  {
    role: 'assistant',
    parts: [
      { kind: 'text', text: 'Let me read it.' },
      { kind: 'toolCall', callId: 'call_1', name: 'read_file', input: { path: 'src/app.ts' } }
    ]
  },
  {
    role: 'user',
    parts: [{ kind: 'toolResult', callId: 'call_1', content: 'export const add = 1;' }]
  }
];

test('OpenAI: assistant text and tool calls stay in one message with string arguments', () => {
  const out = toOpenAiMessages(toolLoop);
  assert.deepEqual(out[2], {
    role: 'assistant',
    content: 'Let me read it.',
    tool_calls: [
      {
        id: 'call_1',
        type: 'function',
        function: { name: 'read_file', arguments: '{"path":"src/app.ts"}' }
      }
    ]
  });
});

test('OpenAI: assistant message with only tool calls has null content', () => {
  const out = toOpenAiMessages([
    { role: 'assistant', parts: [{ kind: 'toolCall', callId: 'c', name: 'run', input: {} }] }
  ]);
  assert.equal(out[0].content, null);
  assert.equal(out[0].tool_calls?.[0].function.arguments, '{}');
});

test('OpenAI: tool results become tool messages with tool_call_id', () => {
  const out = toOpenAiMessages(toolLoop);
  assert.equal(out.length, 4);
  assert.deepEqual(out[3], { role: 'tool', tool_call_id: 'call_1', content: 'export const add = 1;' });
});

test('OpenAI: user text that follows tool results comes after the tool messages', () => {
  const out = toOpenAiMessages([
    {
      role: 'user',
      parts: [
        { kind: 'toolResult', callId: 'a', content: 'one' },
        { kind: 'text', text: 'now continue' },
        { kind: 'toolResult', callId: 'b', content: 'two' }
      ]
    }
  ]);
  assert.deepEqual(
    out.map((m) => [m.role, m.tool_call_id ?? m.content]),
    [
      ['tool', 'a'],
      ['tool', 'b'],
      ['user', 'now continue']
    ]
  );
});

test('OpenAI: empty system and user messages are still sent as empty strings', () => {
  const out = toOpenAiMessages([{ role: 'user', parts: [] }]);
  assert.deepEqual(out, [{ role: 'user', content: '' }]);
});

test('Ollama: tool calls keep object arguments and results carry tool_name', () => {
  const out = toOllamaMessages(toolLoop);
  assert.deepEqual(out[2], {
    role: 'assistant',
    content: 'Let me read it.',
    tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: { path: 'src/app.ts' } } }]
  });
  assert.deepEqual(out[3], {
    role: 'tool',
    tool_name: 'read_file',
    tool_call_id: 'call_1',
    content: 'export const add = 1;'
  });
});

const withImage: NeutralMessage[] = [
  {
    role: 'user',
    parts: [
      { kind: 'text', text: 'What is in this picture?' },
      { kind: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' }
    ]
  }
];

test('OpenAI: images become image_url parts with a data URL next to the text', () => {
  assert.deepEqual(toOpenAiMessages(withImage), [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'What is in this picture?' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }
      ]
    }
  ]);
});

test('Ollama: images go in the message images list as plain base64', () => {
  assert.deepEqual(toOllamaMessages(withImage), [
    { role: 'user', content: 'What is in this picture?', images: ['iVBORw0KGgo='] }
  ]);
});

test('messages without images keep plain string content', () => {
  assert.equal(typeof toOpenAiMessages(toolLoop)[1].content, 'string');
  assert.equal('images' in toOllamaMessages(toolLoop)[1], false);
});
