// Parsing of model metadata from Ollama and LM Studio, and the decisions built
// on it (tool support, context window). No `vscode` imports: unit tested.

export type ChatModelVisibilityMode = 'balanced' | 'strict' | 'all-chat-models';

export interface ModelMetadata {
  /** true/false when the server says so, undefined when it does not report it. */
  toolCalling: boolean | undefined;
  vision: boolean;
  contextLength: number | undefined;
}

export interface LmStudioModel extends ModelMetadata {
  id: string;
}

interface OllamaShowResponse {
  capabilities?: string[];
  model_info?: Record<string, unknown>;
}

export function parseOllamaShow(show: OllamaShowResponse): ModelMetadata {
  const capabilities = Array.isArray(show.capabilities) ? show.capabilities : undefined;
  const info = show.model_info || {};
  const arch = typeof info['general.architecture'] === 'string' ? info['general.architecture'] : undefined;
  const fromArch = arch ? info[`${arch}.context_length`] : undefined;
  const anyContext = Object.entries(info).find(([key]) => key.endsWith('.context_length'))?.[1];
  const context = typeof fromArch === 'number' ? fromArch : typeof anyContext === 'number' ? anyContext : undefined;
  return {
    toolCalling: capabilities ? capabilities.includes('tools') : undefined,
    vision: capabilities ? capabilities.includes('vision') : false,
    contextLength: context
  };
}

interface LmStudioV1Entry {
  type?: string;
  key?: string;
  max_context_length?: number;
  capabilities?: { trained_for_tool_use?: boolean; vision?: boolean };
  loaded_instances?: Array<{ config?: { context_length?: number } }>;
}

interface LmStudioV0Entry {
  id?: string;
  object?: string;
  type?: string;
  capabilities?: string[];
  max_context_length?: number;
  loaded_context_length?: number;
}

/** Accepts LM Studio /api/v1/models, /api/v0/models, or OpenAI /v1/models. */
export function parseLmStudioModels(json: { models?: LmStudioV1Entry[]; data?: LmStudioV0Entry[] }): LmStudioModel[] {
  if (Array.isArray(json.models)) {
    return json.models
      .filter((entry) => entry.key && !isEmbeddingType(entry.type))
      .map((entry) => ({
        id: entry.key as string,
        // LM Studio offers tools to every LLM (non-trained ones via its default prompt
        // format), so "not trained" means unknown rather than unsupported.
        toolCalling: entry.capabilities?.trained_for_tool_use === true ? true : undefined,
        vision: entry.capabilities?.vision === true,
        contextLength: entry.loaded_instances?.[0]?.config?.context_length ?? entry.max_context_length
      }));
  }

  return (json.data || [])
    .filter((entry) => entry.id && !isEmbeddingType(entry.type))
    .map((entry) => ({
      id: entry.id as string,
      toolCalling: Array.isArray(entry.capabilities) && entry.capabilities.includes('tool_use') ? true : undefined,
      vision: entry.type === 'vlm',
      contextLength: entry.loaded_context_length ?? entry.max_context_length
    }));
}

function isEmbeddingType(type: string | undefined): boolean {
  return !!type && type.toLowerCase().startsWith('embedding');
}

export function isEmbeddingLikeModel(modelId: string): boolean {
  const value = modelId.toLowerCase();
  return ['embed', 'rerank', 'bge-m3'].some((token) => value.includes(token));
}

export function resolveToolSupport(options: {
  modelId: string;
  allowlist: string[];
  metadata: boolean | undefined;
  visibilityMode: ChatModelVisibilityMode;
}): { supported: boolean; reason: string } {
  const allowlist = new Set(options.allowlist || []);
  if (allowlist.size) {
    return allowlist.has(options.modelId)
      ? { supported: true, reason: 'Listed in the tool-calling allowlist.' }
      : { supported: false, reason: 'A tool-calling allowlist is set and this model is not in it.' };
  }
  if (isEmbeddingLikeModel(options.modelId)) {
    return { supported: false, reason: 'Looks like an embedding or rerank model.' };
  }
  if (options.visibilityMode === 'all-chat-models') {
    return { supported: true, reason: 'Visibility mode all-chat-models advertises tools for every chat model.' };
  }
  if (options.metadata === true) {
    return { supported: true, reason: 'The server reports tool-calling support for this model.' };
  }
  if (options.metadata === false) {
    return { supported: false, reason: 'The server reports that this model does not support tool calling.' };
  }
  return options.visibilityMode === 'balanced'
    ? { supported: true, reason: 'The server does not report tool support, so balanced mode assumes it.' }
    : { supported: false, reason: 'The server does not report tool support, and strict mode requires it.' };
}

export const DEFAULT_MAX_OUTPUT_TOKENS = 4096;

export function planContextWindow(options: {
  modelContextLength: number | undefined;
  configured: number;
}): { numCtx: number; maxInputTokens: number; maxOutputTokens: number } {
  const numCtx = options.modelContextLength
    ? Math.min(options.modelContextLength, options.configured)
    : options.configured;
  const maxOutputTokens = Math.min(DEFAULT_MAX_OUTPUT_TOKENS, Math.floor(numCtx / 4));
  return { numCtx, maxInputTokens: numCtx - maxOutputTokens, maxOutputTokens };
}
