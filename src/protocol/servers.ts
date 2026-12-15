// User-defined model servers (provider profiles): generic OpenAI-compatible
// endpoints and llama.cpp's llama-server. Parses the `servers` setting and the
// servers' metadata. No `vscode` imports: unit tested.

import { validateEndpoint } from './endpoints';
import { isEmbeddingLikeModel, ModelMetadata } from './metadata';

export type ServerKind = 'openai' | 'llamacpp';

export interface ServerProfile {
  /** Stable id derived from the name: lowercase letters, digits and dashes. */
  id: string;
  name: string;
  kind: ServerKind;
  /** Validated base URL without a trailing `/v1`; requests append `/v1/...`. */
  baseUrl: string;
  enabled: boolean;
  /** Context window to report when the server cannot tell us. */
  contextLength: number | undefined;
  models: string[];
  toolCallingModels: string[];
}

export const SERVER_TYPES: Record<string, ServerKind> = {
  'openai-compatible': 'openai',
  'llama.cpp': 'llamacpp'
};

export const DEFAULT_SERVER_CONTEXT = 32768;
const MIN_CONTEXT = 512;

export function serverKindLabel(kind: ServerKind): string {
  return kind === 'llamacpp' ? 'llama.cpp' : 'OpenAI-compatible';
}

export function profileIdFor(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

/** Validates the `bbaLocalLlmBridge.servers` setting. Bad entries are reported, never guessed at. */
export function parseServerProfiles(raw: unknown): { profiles: ServerProfile[]; errors: string[] } {
  if (raw === undefined || raw === null) {
    return { profiles: [], errors: [] };
  }
  if (!Array.isArray(raw)) {
    return { profiles: [], errors: ['The servers setting must be a list of server entries.'] };
  }
  const profiles: ServerProfile[] = [];
  const errors: string[] = [];
  raw.forEach((entry: unknown, index) => {
    try {
      const profile = parseProfile(entry, index);
      if (profiles.some((existing) => existing.id === profile.id)) {
        throw new Error(`Server "${profile.name}": the id "${profile.id}" is already used by another server. Give it a different name.`);
      }
      profiles.push(profile);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  });
  return { profiles, errors };
}

function parseProfile(entry: unknown, index: number): ServerProfile {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`Server entry ${index + 1} is not an object.`);
  }
  const value = entry as Record<string, unknown>;
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  if (!name) {
    throw new Error(`Server entry ${index + 1} needs a "name".`);
  }
  const id = profileIdFor(name);
  if (!id) {
    throw new Error(`Server "${name}": the name needs at least one letter or digit.`);
  }
  const kind = typeof value.type === 'string' ? SERVER_TYPES[value.type] : undefined;
  if (!kind) {
    throw new Error(`Server "${name}": "type" must be one of ${Object.keys(SERVER_TYPES).map((t) => `"${t}"`).join(', ')}.`);
  }
  let endpoint;
  try {
    endpoint = validateEndpoint(typeof value.baseUrl === 'string' ? value.baseUrl : '');
  } catch (error) {
    throw new Error(`Server "${name}": ${error instanceof Error ? error.message : String(error)}`);
  }
  let contextLength: number | undefined;
  if (value.contextLength !== undefined) {
    if (typeof value.contextLength !== 'number' || !Number.isInteger(value.contextLength) || value.contextLength < MIN_CONTEXT) {
      throw new Error(`Server "${name}": "contextLength" must be a whole number of at least ${MIN_CONTEXT}.`);
    }
    contextLength = value.contextLength;
  }
  return {
    id,
    name,
    kind,
    baseUrl: endpoint.baseUrl.replace(/\/v1$/, ''),
    enabled: value.enabled !== false,
    contextLength,
    models: stringList(value.models),
    toolCallingModels: stringList(value.toolCallingModels)
  };
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/** Model ids shown to VS Code are `<source>::<model>`; the source never contains `::`. */
export function encodeModelKey(source: string, modelId: string): string {
  return `${source}::${modelId}`;
}

export function decodeModelKey(key: string): { source: string; modelId: string } {
  const at = key.indexOf('::');
  return at === -1 ? { source: key, modelId: '' } : { source: key.slice(0, at), modelId: key.slice(at + 2) };
}

export interface ListedModel extends ModelMetadata {
  id: string;
  /** Context the server is running this model with (llama.cpp `meta.n_ctx`), when reported. */
  runtimeContextLength: number | undefined;
}

interface OpenAiModelEntry {
  id?: unknown;
  meta?: { n_ctx_train?: unknown; n_ctx?: unknown };
  architecture?: { input_modalities?: unknown };
}

/** OpenAI `/v1/models`, including llama.cpp's `meta.n_ctx` and `meta.n_ctx_train`. */
export function parseOpenAiModelList(response: unknown): ListedModel[] {
  const json = (response ?? {}) as { data?: OpenAiModelEntry[] };
  return (Array.isArray(json.data) ? json.data : [])
    .filter((entry): entry is OpenAiModelEntry & { id: string } => typeof entry?.id === 'string' && !!entry.id)
    .filter((entry) => !isEmbeddingLikeModel(entry.id))
    .map((entry) => ({
      id: entry.id,
      toolCalling: undefined,
      vision: Array.isArray(entry.architecture?.input_modalities) && entry.architecture.input_modalities.includes('image'),
      contextLength: positive(entry.meta?.n_ctx_train),
      runtimeContextLength: positive(entry.meta?.n_ctx)
    }));
}

/** llama-server names models by their file path; show just the file name. */
export function displayModelName(id: string): string {
  const match = /([^/\\]+)\.gguf$/i.exec(id);
  return match && /[/\\]/.test(id) ? match[1] : id;
}

interface LlamaCppProps {
  default_generation_settings?: { n_ctx?: unknown };
  modalities?: { vision?: unknown };
  chat_template_caps?: { supports_tool_calls?: unknown; supports_tools?: unknown };
}

/** llama-server `/props`: the context it was started with, vision, and whether its chat template handles tools. */
export function parseLlamaCppProps(response: unknown): ModelMetadata {
  const json = (response ?? {}) as LlamaCppProps;
  const caps = json.chat_template_caps;
  const toolFlag = typeof caps?.supports_tool_calls === 'boolean' ? caps.supports_tool_calls : caps?.supports_tools;
  return {
    contextLength: positive(json.default_generation_settings?.n_ctx),
    vision: json.modalities?.vision === true,
    toolCalling: typeof toolFlag === 'boolean' ? toolFlag : undefined
  };
}

/**
 * Context window to report for a custom server. These servers fix the context
 * when they start, so we only report it: the user's setting first, then what
 * the server says it is running with, then the model's training context
 * capped at the default.
 */
export function planServerContext(options: { configured?: number; runtime?: number; trained?: number }): number {
  if (options.configured) {
    return options.configured;
  }
  if (options.runtime) {
    return options.runtime;
  }
  return options.trained ? Math.min(options.trained, DEFAULT_SERVER_CONTEXT) : DEFAULT_SERVER_CONTEXT;
}

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Model visibility after the user edits the list: models listed now follow the
 * ticks, and models that are not listed now (server offline) keep their state.
 */
export function nextHiddenModels(options: { previous: readonly string[]; listed: readonly string[]; picked: readonly string[] }): string[] {
  const listed = new Set(options.listed);
  const picked = new Set(options.picked);
  return [
    ...options.previous.filter((key) => !listed.has(key)),
    ...options.listed.filter((key) => !picked.has(key))
  ];
}

export interface ServerEntryInput {
  name: string;
  type: string;
  baseUrl: string;
}

/** Returns the servers setting with one more entry, validated the same way the setting is read. */
export function addServerEntry(current: unknown, entry: ServerEntryInput): unknown[] {
  const list = Array.isArray(current) ? current : [];
  const added = parseServerProfiles([entry]);
  if (added.errors.length) {
    throw new Error(added.errors[0]);
  }
  const id = added.profiles[0].id;
  if (parseServerProfiles(list).profiles.some((profile) => profile.id === id)) {
    throw new Error(`Server "${entry.name}": the id "${id}" is already used by another server. Give it a different name.`);
  }
  return [...list, entry];
}

/** Returns the servers setting without the entry whose derived id matches. Unparseable entries are kept. */
export function removeServerEntry(current: unknown, id: string): unknown[] {
  const list = Array.isArray(current) ? current : [];
  return list.filter((entry) => {
    const name = (entry as { name?: unknown } | null)?.name;
    return !(typeof name === 'string' && profileIdFor(name.trim()) === id);
  });
}
