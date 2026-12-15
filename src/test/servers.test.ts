import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  decodeModelKey,
  encodeModelKey,
  parseLlamaCppProps,
  parseOpenAiModelList,
  parseServerProfiles,
  planServerContext,
  nextHiddenModels,
  addServerEntry,
  removeServerEntry,
  displayModelName
} from '../protocol/servers';

test('profiles: a valid OpenAI-compatible and llama.cpp entry are parsed with defaults', () => {
  const { profiles, errors } = parseServerProfiles([
    { name: 'vLLM box', type: 'openai-compatible', baseUrl: 'http://127.0.0.1:8000/v1/' },
    { name: 'llama', type: 'llama.cpp', baseUrl: 'http://localhost:8080', contextLength: 16384, models: ['a'] }
  ]);
  assert.deepEqual(errors, []);
  assert.deepEqual(profiles, [
    {
      id: 'vllm-box',
      name: 'vLLM box',
      kind: 'openai',
      baseUrl: 'http://127.0.0.1:8000',
      enabled: true,
      contextLength: undefined,
      models: [],
      toolCallingModels: []
    },
    {
      id: 'llama',
      name: 'llama',
      kind: 'llamacpp',
      baseUrl: 'http://localhost:8080',
      enabled: true,
      contextLength: 16384,
      models: ['a'],
      toolCallingModels: []
    }
  ]);
});

test('profiles: invalid entries are reported, never silently used', () => {
  const { profiles, errors } = parseServerProfiles([
    { name: 'no type', baseUrl: 'http://127.0.0.1:1' },
    { name: 'bad url', type: 'openai-compatible', baseUrl: 'ftp://x' },
    { name: 'creds', type: 'openai-compatible', baseUrl: 'http://user:pw@127.0.0.1:1' },
    { type: 'llama.cpp', baseUrl: 'http://127.0.0.1:2' },
    { name: '!!!', type: 'llama.cpp', baseUrl: 'http://127.0.0.1:2' },
    'junk',
    { name: 'Dup', type: 'llama.cpp', baseUrl: 'http://127.0.0.1:3' },
    { name: 'dup', type: 'llama.cpp', baseUrl: 'http://127.0.0.1:4' }
  ]);
  assert.deepEqual(profiles.map((p) => p.id), ['dup']);
  assert.equal(errors.length, 7);
  assert.match(errors.join('\n'), /no type.*type/);
  assert.match(errors.join('\n'), /bad url/);
  assert.match(errors.join('\n'), /credentials/);
  assert.match(errors.join('\n'), /"dup".*already/i);
});

test('profiles: a non-array setting is an error; an empty one is fine', () => {
  assert.deepEqual(parseServerProfiles(undefined), { profiles: [], errors: [] });
  assert.deepEqual(parseServerProfiles([]), { profiles: [], errors: [] });
  assert.equal(parseServerProfiles({}).errors.length, 1);
});

test('profiles: disabled entries keep enabled false; bad contextLength is an error', () => {
  const { profiles, errors } = parseServerProfiles([
    { name: 'off', type: 'llama.cpp', baseUrl: 'http://127.0.0.1:2', enabled: false },
    { name: 'tiny', type: 'llama.cpp', baseUrl: 'http://127.0.0.1:2', contextLength: 10 }
  ]);
  assert.equal(profiles[0].enabled, false);
  assert.equal(profiles.length, 1);
  assert.match(errors[0], /contextLength/);
});

test('model keys round-trip for built-in and custom servers, including model ids with ::', () => {
  for (const source of ['ollama', 'lmstudio', 'server:vllm-box']) {
    const key = encodeModelKey(source, 'org/model::v1');
    assert.deepEqual(decodeModelKey(key), { source, modelId: 'org/model::v1' });
  }
  assert.equal(encodeModelKey('ollama', 'qwen2.5:3b'), 'ollama::qwen2.5:3b');
});

test('OpenAI /v1/models: reads ids, llama.cpp training context, skips embedding models', () => {
  const models = parseOpenAiModelList({
    object: 'list',
    data: [
      { id: 'unsloth/Qwen3-8B-GGUF', owned_by: 'llamacpp', meta: { n_ctx_train: 40960 } },
      { id: 'text-embedding-nomic' },
      { id: 'mistral-small' },
      { notAnId: true }
    ]
  });
  assert.deepEqual(models, [
    { id: 'unsloth/Qwen3-8B-GGUF', toolCalling: undefined, vision: false, contextLength: 40960, runtimeContextLength: undefined },
    { id: 'mistral-small', toolCalling: undefined, vision: false, contextLength: undefined, runtimeContextLength: undefined }
  ]);
  assert.deepEqual(parseOpenAiModelList({}), []);
});

test('llama.cpp /props: runtime context, vision and template tool capability', () => {
  assert.deepEqual(
    parseLlamaCppProps({
      default_generation_settings: { n_ctx: 65536 },
      modalities: { vision: true, audio: false },
      chat_template_caps: { supports_tool_calls: true }
    }),
    { contextLength: 65536, vision: true, toolCalling: true }
  );
  assert.deepEqual(
    parseLlamaCppProps({ chat_template_caps: { supports_tools: false } }),
    { contextLength: undefined, vision: false, toolCalling: false }
  );
  assert.deepEqual(parseLlamaCppProps({}), { contextLength: undefined, vision: false, toolCalling: undefined });
});

test('server context: profile setting wins, then the runtime context, then the training context capped at the default', () => {
  assert.equal(planServerContext({ configured: 8192, runtime: 65536, trained: 131072 }), 8192);
  assert.equal(planServerContext({ runtime: 65536, trained: 131072 }), 65536);
  assert.equal(planServerContext({ trained: 131072 }), 32768);
  assert.equal(planServerContext({ trained: 4096 }), 4096);
  assert.equal(planServerContext({}), 32768);
});

test('model visibility: unticked models are hidden, ticked ones shown, models not listed now keep their state', () => {
  assert.deepEqual(
    nextHiddenModels({
      previous: ['ollama::old', 'lmstudio::b'],
      listed: ['lmstudio::a', 'lmstudio::b', 'ollama::c'],
      picked: ['lmstudio::b', 'ollama::c']
    }),
    ['ollama::old', 'lmstudio::a']
  );
});

test('adding a server: appends a validated entry, rejects duplicates and bad URLs', () => {
  const existing = [{ name: 'One', type: 'llama.cpp', baseUrl: 'http://127.0.0.1:8080' }];
  assert.deepEqual(addServerEntry(existing, { name: 'Two', type: 'openai-compatible', baseUrl: 'http://127.0.0.1:8000/v1' }), [
    ...existing,
    { name: 'Two', type: 'openai-compatible', baseUrl: 'http://127.0.0.1:8000/v1' }
  ]);
  assert.throws(() => addServerEntry(existing, { name: 'one', type: 'llama.cpp', baseUrl: 'http://127.0.0.1:9' }), /already/);
  assert.throws(() => addServerEntry(existing, { name: 'Three', type: 'llama.cpp', baseUrl: 'nope' }), /Invalid endpoint/);
  assert.deepEqual(addServerEntry(undefined, existing[0]), existing);
});

test('removing a server drops only the entry with that id', () => {
  const list = [
    { name: 'One', type: 'llama.cpp', baseUrl: 'http://127.0.0.1:8080' },
    { name: 'Two', type: 'openai-compatible', baseUrl: 'http://127.0.0.1:8000' },
    'junk'
  ];
  assert.deepEqual(removeServerEntry(list, 'one'), list.slice(1));
});

test('llama.cpp /v1/models: meta.n_ctx is the context the server is running with', () => {
  const [model] = parseOpenAiModelList({
    data: [{ id: 'D:/models/Qwen3.5-9B-Q4_K_M.gguf', meta: { n_ctx: 32768, n_ctx_train: 262144 } }]
  });
  assert.equal(model.runtimeContextLength, 32768);
  assert.equal(model.contextLength, 262144);
});

test('display names: llama.cpp file paths become the file name, other ids are unchanged', () => {
  assert.equal(displayModelName('D:/lm-studio-models/x/Qwen3.5-9B-Q4_K_M.gguf'), 'Qwen3.5-9B-Q4_K_M');
  assert.equal(displayModelName('C:\\models\\phi-4.GGUF'), 'phi-4');
  assert.equal(displayModelName('qwen/qwen3-8b'), 'qwen/qwen3-8b');
  assert.equal(displayModelName('unsloth/Qwen3-8B-GGUF'), 'unsloth/Qwen3-8B-GGUF');
});

test('OpenAI /v1/models: image input modality marks a model as vision-capable', () => {
  const [model] = parseOpenAiModelList({
    data: [{ id: 'm.gguf', architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] } }]
  });
  assert.equal(model.vision, true);
});
