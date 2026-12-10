import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  parseLmStudioModels,
  parseOllamaShow,
  planContextWindow,
  resolveToolSupport
} from '../protocol/metadata';

test('Ollama /api/show: reads tools capability and architecture context length', () => {
  const info = parseOllamaShow({
    capabilities: ['completion', 'tools', 'vision'],
    model_info: { 'general.architecture': 'qwen2', 'qwen2.context_length': 32768 }
  });
  assert.deepEqual(info, { toolCalling: true, vision: true, contextLength: 32768 });
});

test('Ollama /api/show: completion-only model reports no tools; missing capabilities means unknown', () => {
  assert.equal(parseOllamaShow({ capabilities: ['completion'] }).toolCalling, false);
  assert.equal(parseOllamaShow({}).toolCalling, undefined);
});

test('LM Studio v1 list: reads key, trained_for_tool_use, loaded context and skips embeddings', () => {
  const models = parseLmStudioModels({
    models: [
      {
        type: 'llm',
        key: 'qwen/qwen3-8b',
        max_context_length: 40960,
        capabilities: { trained_for_tool_use: true, vision: false },
        loaded_instances: [{ config: { context_length: 8192 } }]
      },
      { type: 'embedding', key: 'nomic-embed', max_context_length: 2048 }
    ]
  });
  assert.deepEqual(models, [
    { id: 'qwen/qwen3-8b', toolCalling: true, vision: false, contextLength: 8192 }
  ]);
});

test('LM Studio: a model not trained for tool use is "unknown", not "unsupported" (LM Studio still offers tools via its default format)', () => {
  const v1 = parseLmStudioModels({
    models: [{ type: 'llm', key: 'qwen2.5-coder', max_context_length: 32768, capabilities: { trained_for_tool_use: false, vision: false } }]
  });
  assert.equal(v1[0].toolCalling, undefined);
  const v0 = parseLmStudioModels({ data: [{ id: 'qwen2.5-coder', type: 'llm', max_context_length: 32768 }] });
  assert.equal(v0[0].toolCalling, undefined);
});

test('LM Studio v0 list: capabilities array and loaded_context_length', () => {
  const models = parseLmStudioModels({
    data: [
      { id: 'a', type: 'llm', capabilities: ['tool_use'], max_context_length: 32768 },
      { id: 'b', type: 'vlm', max_context_length: 4096, loaded_context_length: 4096 },
      { id: 'e', type: 'embeddings' }
    ]
  });
  assert.deepEqual(models, [
    { id: 'a', toolCalling: true, vision: false, contextLength: 32768 },
    { id: 'b', toolCalling: undefined, vision: true, contextLength: 4096 }
  ]);
});

test('OpenAI /v1/models list: tool support unknown', () => {
  assert.deepEqual(parseLmStudioModels({ data: [{ id: 'x', object: 'model' }] }), [
    { id: 'x', toolCalling: undefined, vision: false, contextLength: undefined }
  ]);
});

test('tool support: allowlist wins, then metadata, then visibility mode', () => {
  const base = { modelId: 'm', allowlist: [] as string[], visibilityMode: 'balanced' as const };
  assert.equal(resolveToolSupport({ ...base, allowlist: ['m'], metadata: false }).supported, true);
  assert.equal(resolveToolSupport({ ...base, allowlist: ['other'], metadata: true }).supported, false);
  assert.equal(resolveToolSupport({ ...base, metadata: true }).supported, true);
  assert.equal(resolveToolSupport({ ...base, metadata: false }).supported, false);
  assert.equal(resolveToolSupport({ ...base, metadata: false, visibilityMode: 'all-chat-models' }).supported, true);
  assert.equal(resolveToolSupport({ ...base, metadata: undefined }).supported, true);
  assert.equal(resolveToolSupport({ ...base, metadata: undefined, visibilityMode: 'strict' }).supported, false);
  assert.equal(resolveToolSupport({ ...base, modelId: 'nomic-embed-text', metadata: undefined }).supported, false);
});

test('context window: Ollama num_ctx is capped by setting and model limit', () => {
  assert.deepEqual(planContextWindow({ modelContextLength: 262144, configured: 32768 }), {
    numCtx: 32768,
    maxInputTokens: 28672,
    maxOutputTokens: 4096
  });
  assert.equal(planContextWindow({ modelContextLength: 8192, configured: 32768 }).numCtx, 8192);
  assert.equal(planContextWindow({ modelContextLength: undefined, configured: 16384 }).numCtx, 16384);
});
