import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { IMAGE_TOKEN_ESTIMATE, MESSAGE_OVERHEAD_TOKENS, TokenCalibration, estimatePartTokens, estimateRequestTokens, estimateTextTokens } from '../protocol/tokens';

// Real token counts from the Qwen3.5 tokenizer (llama-server /tokenize, 2026-12-15).
const MEASURED: Array<[string, string, number]> = [
  ['prose', 'The extension registers a language model provider. When VS Code asks for models, it discovers them from Ollama and LM Studio, then forwards chat requests with streaming responses.', 34],
  ['code', 'export function planContextWindow(options: { modelContextLength: number | undefined; configured: number }) {\n  const numCtx = options.modelContextLength\n    ? Math.min(options.modelContextLength, options.configured)\n    : options.configured;\n  return { numCtx, maxInputTokens: numCtx - 4096 };\n}\n', 75],
  ['json', JSON.stringify({ type: 'function', function: { name: 'read_file', description: 'Read a text file from the workspace. Returns its full contents.', parameters: { type: 'object', properties: { path: { type: 'string', description: 'Path relative to the workspace root' } }, required: ['path'] } } }), 56],
  ['chinese', '人工智能正在改变软件开发的方式。本地模型可以在没有网络连接的情况下运行，保护用户的隐私和源代码。', 20],
  ['hindi', 'स्थानीय भाषा मॉडल आपके कंप्यूटर पर चलते हैं और आपका कोड कहीं नहीं भेजते।', 31],
  ['russian', 'Привет, как дела? Всё хорошо, спасибо. Локальные модели работают без интернета.', 20],
  ['numbers', '1234567890 3.14159265 2026-12-15 0xFFAA12 192.168.1.10', 51]
];

for (const [name, text, real] of MEASURED) {
  test(`estimate is within 35% of the real count, never far below it: ${name}`, () => {
    const estimate = estimateTextTokens(text);
    assert.ok(estimate >= real * 0.9, `${name}: estimate ${estimate} is too far below ${real}`);
    assert.ok(estimate <= real * 1.35, `${name}: estimate ${estimate} is too far above ${real}`);
  });
}

test('characters/4 badly undercounts non-Latin scripts and digits; the estimate does not', () => {
  for (const [name, text, real] of MEASURED.filter(([n]) => ['chinese', 'hindi', 'numbers'].includes(n))) {
    assert.ok(Math.ceil(text.length / 4) < real * 0.7, `${name}: chars/4 was expected to undercount`);
    assert.ok(estimateTextTokens(text) >= real * 0.9, name);
  }
});

test('empty text is zero tokens; any non-empty text is at least one', () => {
  assert.equal(estimateTextTokens(''), 0);
  assert.equal(estimateTextTokens('a'), 1);
});

test('parts: images count as a fixed budget, not by their byte size; tool calls count name and arguments', () => {
  assert.equal(estimatePartTokens({ kind: 'image', byteLength: 2_000_000 }), IMAGE_TOKEN_ESTIMATE);
  assert.equal(estimatePartTokens({ kind: 'text', text: 'hello world' }), estimateTextTokens('hello world'));
  assert.equal(
    estimatePartTokens({ kind: 'toolCall', name: 'read_file', input: { path: 'a.ts' } }),
    estimateTextTokens('read_file') + estimateTextTokens('{"path":"a.ts"}')
  );
});

test('calibration: starts at 1, follows the server-reported prompt size, and stays clamped', () => {
  const calibration = new TokenCalibration();
  assert.equal(calibration.factor('m'), 1);
  calibration.record('m', 1000, 1300);
  assert.ok(calibration.factor('m') > 1 && calibration.factor('m') <= 1.3);
  for (let i = 0; i < 20; i += 1) {
    calibration.record('m', 1000, 1300);
  }
  assert.ok(Math.abs(calibration.factor('m') - 1.3) < 0.01);
  calibration.record('wild', 100, 100_000);
  assert.ok(calibration.factor('wild') <= 2);
  calibration.record('tiny', 1000, 1);
  assert.ok(calibration.factor('tiny') >= 0.6);
  assert.equal(calibration.factor('other'), 1, 'each model is calibrated separately');
});

test('calibration ignores tiny or missing samples, which are dominated by template overhead', () => {
  const calibration = new TokenCalibration();
  calibration.record('m', 50, 400);
  calibration.record('m', 1000, undefined);
  calibration.record('m', 0, 10);
  assert.equal(calibration.factor('m'), 1);
});

test('request estimate: messages, tool results, per-message overhead and the tool schemas', () => {
  const tools = [{ name: 'read_file', description: 'Read a file', inputSchema: { type: 'object' } }];
  const messages = [
    { role: 'user' as const, parts: [{ kind: 'text' as const, text: 'fix the bug' }] },
    { role: 'assistant' as const, parts: [{ kind: 'toolCall' as const, callId: 'c', name: 'read_file', input: { path: 'a' } }] },
    { role: 'user' as const, parts: [{ kind: 'toolResult' as const, callId: 'c', content: 'const a = 1;' }] }
  ];
  const expected =
    estimateTextTokens('fix the bug') +
    estimateTextTokens('read_file') + estimateTextTokens('{"path":"a"}') +
    estimateTextTokens('const a = 1;') +
    3 * MESSAGE_OVERHEAD_TOKENS +
    estimateTextTokens(JSON.stringify(tools));
  assert.equal(estimateRequestTokens(messages, tools), expected);
  assert.equal(estimateRequestTokens(messages, []), expected - estimateTextTokens(JSON.stringify(tools)));
});

test('request estimate counts an image as a fixed budget', () => {
  const messages = [{ role: 'user' as const, parts: [{ kind: 'image' as const, mimeType: 'image/png', data: 'x'.repeat(100_000) }] }];
  assert.equal(estimateRequestTokens(messages, []), MESSAGE_OVERHEAD_TOKENS + IMAGE_TOKEN_ESTIMATE);
});
