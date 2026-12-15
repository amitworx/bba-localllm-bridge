import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { modelSizeBillions, recommendationsFor } from '../protocol/recommendations';

const good = { modelId: 'qwen3.5-9b', numCtx: 32768, trainedContext: 262144, toolCalling: true, vision: true };

test('model size is read from common id spellings, and left unknown otherwise', () => {
  assert.equal(modelSizeBillions('qwen3.5-9b'), 9);
  assert.equal(modelSizeBillions('Qwen2.5-Coder-1.5B-Instruct-Q4_K_M'), 1.5);
  assert.equal(modelSizeBillions('qwen3.6-35b-a3b'), 35);
  assert.equal(modelSizeBillions('llama3.1:8b-instruct-q4_K_M'), 8);
  assert.equal(modelSizeBillions('gemma-4-e4b-it'), 4);
  assert.equal(modelSizeBillions('mistral-nemo'), undefined);
});

test('a capable setup gets no warnings, only what it is good for', () => {
  const result = recommendationsFor(good);
  assert.deepEqual(result.warnings, []);
  assert.ok(result.notes.some((note) => /images/i.test(note)));
});

test('small context for Agent mode, with the larger trained context named', () => {
  const result = recommendationsFor({ ...good, numCtx: 8192 });
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /8192/);
  assert.match(result.warnings[0], /32768/);
});

test('no native tool calling says to use Ask mode or a tool-trained model', () => {
  const result = recommendationsFor({ ...good, toolCalling: false });
  assert.ok(result.warnings.some((warning) => /Ask mode/.test(warning)));
});

test('very small models and reasoning models get their own advice', () => {
  assert.ok(recommendationsFor({ ...good, modelId: 'qwen2.5-coder-1.5b' }).warnings.some((w) => /small/i.test(w)));
  assert.ok(recommendationsFor({ ...good, modelId: 'ministral-3-14b-reasoning-2512' }).notes.some((n) => /reasoning/i.test(n)));
  assert.ok(recommendationsFor({ ...good, modelId: 'devstral-small-2-24b-instruct' }).notes.some((n) => /coding/i.test(n)));
});
