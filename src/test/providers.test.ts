import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { PROVIDERS, ProviderKind, providerFor } from '../backends/providers';

type Route = (body: unknown) => { status?: number; json: unknown };

function routes(table: Record<string, Route>, seen: string[] = []): typeof fetch {
  return (async (url: string, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    seen.push(`${init?.method ?? 'GET'} ${path} ${new Headers(init?.headers).get('authorization') ?? '-'}`);
    const route = table[path];
    if (!route) {
      return new Response('not found', { status: 404 });
    }
    const out = route(init?.body ? JSON.parse(String(init.body)) : undefined);
    return new Response(JSON.stringify(out.json), { status: out.status ?? 200 });
  }) as typeof fetch;
}

const connection = (fetchImpl: typeof fetch, apiKey?: string) => ({ baseUrl: 'http://local', apiKey, timeoutMs: 5000, fetchImpl });

test('every provider kind has an adapter with the full interface', () => {
  const kinds: ProviderKind[] = ['ollama', 'lmstudio', 'openai', 'llamacpp'];
  assert.deepEqual(Object.keys(PROVIDERS).sort(), [...kinds].sort());
  for (const kind of kinds) {
    const adapter = providerFor(kind);
    assert.equal(adapter.kind, kind);
    assert.ok(adapter.label);
    assert.equal(typeof adapter.listModels, 'function');
    assert.equal(typeof adapter.contextLength, 'function');
    assert.equal(typeof adapter.chat, 'function');
  }
});

test('Ollama: tags plus /api/show give tools, vision and trained context; context is capped by the setting', async () => {
  const fetchImpl = routes({
    '/api/tags': () => ({ json: { models: [{ name: 'qwen3:8b', digest: 'abc', modified_at: '2026-01-01T00:00:00Z' }] } }),
    '/api/show': () => ({ json: { capabilities: ['completion', 'tools'], model_info: { 'general.architecture': 'qwen3', 'qwen3.context_length': 40960 } } })
  });
  const [model] = await providerFor('ollama').listModels(connection(fetchImpl));
  assert.equal(model.id, 'qwen3:8b');
  assert.equal(model.toolCalling, true);
  assert.equal(model.trainedContext, 40960);
  assert.equal(providerFor('ollama').contextLength(model, 32768), 32768);
  assert.equal(providerFor('ollama').contextLength(model, 65536), 40960);
});

test('Ollama: a failing /api/show leaves capabilities unknown instead of failing discovery', async () => {
  const fetchImpl = routes({ '/api/tags': () => ({ json: { models: [{ name: 'other:1b', digest: 'zzz' }] } }), '/api/show': () => ({ status: 500, json: {} }) });
  const [model] = await providerFor('ollama').listModels(connection(fetchImpl));
  assert.equal(model.toolCalling, undefined);
  assert.equal(model.trainedContext, undefined);
});

test('LM Studio: native model list first, with the API key, and the loaded context is used', async () => {
  const seen: string[] = [];
  const fetchImpl = routes(
    {
      '/api/v1/models': () => ({
        json: { models: [{ key: 'qwen3.5-9b', type: 'llm', capabilities: { trained_for_tool_use: true, vision: true }, loaded_instances: [{ config: { context_length: 16384 } }] }] }
      })
    },
    seen
  );
  const [model] = await providerFor('lmstudio').listModels(connection(fetchImpl, 'k'));
  assert.deepEqual(seen, ['GET /api/v1/models Bearer k']);
  assert.equal(model.vision, true);
  assert.equal(providerFor('lmstudio').contextLength(model, undefined), 16384);
});

test('LM Studio: falls back to the OpenAI list, and reports the last error when nothing answers', async () => {
  const fetchImpl = routes({ '/v1/models': () => ({ json: { data: [{ id: 'a' }] } }) });
  assert.deepEqual((await providerFor('lmstudio').listModels(connection(fetchImpl))).map((m) => m.id), ['a']);
  await assert.rejects(providerFor('lmstudio').listModels(connection(routes({}))), /404/);
});

test('OpenAI-compatible: /v1/models only, configured context wins, then trained capped at 32768', async () => {
  const seen: string[] = [];
  const fetchImpl = routes({ '/v1/models': () => ({ json: { data: [{ id: 'm', meta: { n_ctx_train: 131072 } }] } }) }, seen);
  const [model] = await providerFor('openai').listModels(connection(fetchImpl));
  assert.deepEqual(seen, ['GET /v1/models -']);
  assert.equal(providerFor('openai').contextLength(model, undefined), 32768);
  assert.equal(providerFor('openai').contextLength(model, 8192), 8192);
});

test('llama.cpp: /props adds tool support, vision and the running context for a single model', async () => {
  const fetchImpl = routes({
    '/v1/models': () => ({ json: { data: [{ id: 'C:/m/Qwen.gguf', meta: { n_ctx_train: 262144 } }] } }),
    '/props': () => ({ json: { default_generation_settings: { n_ctx: 16384 }, modalities: { vision: true }, chat_template_caps: { supports_tool_calls: true } } })
  });
  const [model] = await providerFor('llamacpp').listModels(connection(fetchImpl));
  assert.equal(model.toolCalling, true);
  assert.equal(model.vision, true);
  assert.equal(providerFor('llamacpp').contextLength(model, undefined), 16384);
});

test('llama.cpp: /props is ignored with several models (router mode) and when it is missing', async () => {
  const props = () => ({ json: { default_generation_settings: { n_ctx: 4096 }, chat_template_caps: { supports_tool_calls: false } } });
  const two = routes({ '/v1/models': () => ({ json: { data: [{ id: 'a' }, { id: 'b' }] } }), '/props': props });
  for (const model of await providerFor('llamacpp').listModels(connection(two))) {
    assert.equal(model.toolCalling, undefined);
    assert.equal(model.runtimeContext, undefined);
  }
  const none = routes({ '/v1/models': () => ({ json: { data: [{ id: 'a' }] } }) });
  assert.equal((await providerFor('llamacpp').listModels(connection(none)))[0].toolCalling, undefined);
});

test('chat: usage is requested only from servers known to accept it; num_ctx only goes to Ollama', async () => {
  const bodies: Record<string, unknown>[] = [];
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response('data: [DONE]\n\n', { status: 200 });
  }) as typeof fetch;
  const request = { baseUrl: 'http://local', modelId: 'm', messages: [], tools: [], toolMode: 'auto' as const, timeoutMs: 5000, numCtx: 8192 };
  const sink = { text: () => undefined, toolCall: () => undefined };
  for (const kind of ['lmstudio', 'openai', 'llamacpp'] as const) {
    await providerFor(kind).chat(request, sink, fetchImpl);
  }
  assert.deepEqual(bodies.map((body) => body.stream_options), [{ include_usage: true }, undefined, { include_usage: true }]);
  assert.ok(bodies.every((body) => !('options' in body) && !('num_ctx' in body)));
});
