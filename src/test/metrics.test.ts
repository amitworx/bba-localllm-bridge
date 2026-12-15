import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { formatStatus, summarizeRequest } from '../protocol/metrics';

const base = {
  started: 1000,
  firstOutputAt: 1500,
  finished: 3500,
  estimatedPromptTokens: 10_000,
  estimatedOutputTokens: 40,
  contextTokens: 32768
};

test('server-reported numbers win: context use, speed from generation time, time to first output', () => {
  const summary = summarizeRequest({
    ...base,
    usage: { promptTokens: 12_000, completionTokens: 50, promptMs: 400, generationMs: 2000 }
  });
  assert.deepEqual(summary, {
    promptTokens: 12_000,
    completionTokens: 50,
    fromServer: true,
    timeToFirstOutputMs: 500,
    totalMs: 2500,
    tokensPerSecond: 25,
    contextTokens: 32768,
    contextUsedPercent: 37
  });
});

test('without server usage, estimates are used and speed comes from the streaming time', () => {
  const summary = summarizeRequest({ ...base, usage: undefined });
  assert.equal(summary.fromServer, false);
  assert.equal(summary.promptTokens, 10_000);
  assert.equal(summary.completionTokens, 40);
  assert.equal(summary.tokensPerSecond, 20); // 40 tokens over 2000 ms after the first output
  assert.equal(summary.contextUsedPercent, 31);
});

test('no output and unknown context leave speed and percentage empty instead of inventing them', () => {
  const summary = summarizeRequest({ ...base, firstOutputAt: undefined, contextTokens: undefined, usage: undefined, estimatedOutputTokens: 0 });
  assert.equal(summary.timeToFirstOutputMs, undefined);
  assert.equal(summary.tokensPerSecond, undefined);
  assert.equal(summary.contextUsedPercent, undefined);
});

test('status text: compact numbers, and a warning at 90% context use', () => {
  const ok = formatStatus('qwen3.5-9b', summarizeRequest({ ...base, usage: { promptTokens: 12_345, completionTokens: 50, promptMs: undefined, generationMs: 2000 } }));
  assert.equal(ok.text, '$(dashboard) qwen3.5-9b · 12.3k/32.8k ctx (38%) · 25 tok/s');
  assert.equal(ok.warning, false);
  const full = formatStatus('m', summarizeRequest({ ...base, usage: { promptTokens: 30_000, completionTokens: 1, promptMs: undefined, generationMs: 100 } }));
  assert.equal(full.warning, true);
  assert.match(full.tooltip, /92% of the context window/);
  assert.match(full.tooltip, /server-reported/);
  const estimated = formatStatus('m', summarizeRequest({ ...base, usage: undefined }));
  assert.match(estimated.text, /~10k\/32.8k ctx/);
  assert.match(estimated.tooltip, /estimated/);
});
