// Provider adapters: the stable interface between the VS Code glue
// (src/extension.ts) and each kind of local server. An adapter knows how to
// list a server's models with their capabilities, how much context to plan
// for, and which wire protocol to chat with. Adding a server type means adding
// one adapter here; nothing else in the request path changes.
// No `vscode` imports: unit tested.

import { ChatRequest, ChatSink, FetchImpl, fetchJson, runOllamaChat, runOpenAiChat } from './chat';
import { ModelMetadata, parseLmStudioModels, parseOllamaShow } from '../protocol/metadata';
import { parseLlamaCppProps, parseOpenAiModelList, planServerContext } from '../protocol/servers';

export type ProviderKind = 'ollama' | 'lmstudio' | 'openai' | 'llamacpp';

/** Where and how to reach one server. */
export interface Connection {
  baseUrl: string;
  /** Sent as a Bearer token when set. */
  apiKey?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  fetchImpl?: FetchImpl;
}

/** One model as the server describes it. Unknown facts stay undefined. */
export interface ProviderModel {
  id: string;
  /** Changes when the model's weights change, so VS Code can refresh it. */
  version: string;
  /** true or false when the server says so, undefined when it does not. */
  toolCalling: boolean | undefined;
  vision: boolean;
  /** Context the model was trained for. */
  trainedContext: number | undefined;
  /** Context the server is running the model with (LM Studio, llama.cpp). */
  runtimeContext: number | undefined;
}

export interface ProviderAdapter {
  readonly kind: ProviderKind;
  /** Name shown to people, e.g. "llama.cpp". */
  readonly label: string;
  /** Lists chat models. Throws when the server cannot be reached or answers with an error. */
  listModels(connection: Connection): Promise<ProviderModel[]>;
  /**
   * Context window to plan requests for. `configured` is the user's setting
   * for this provider (Ollama's contextLength, a server's contextLength), if any.
   */
  contextLength(model: ProviderModel, configured: number | undefined): number;
  /** Streams one chat turn: text, tool calls and usage go to the sink. */
  chat(request: ChatRequest, sink: ChatSink, fetchImpl?: FetchImpl): Promise<void>;
}

export const DEFAULT_CONTEXT = 32768;

function get<T>(connection: Connection, path: string, init: RequestInit = { method: 'GET' }): Promise<T> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (connection.apiKey) {
    headers.Authorization = `Bearer ${connection.apiKey}`;
  }
  return fetchJson<T>(`${connection.baseUrl}${path}`, { ...init, headers }, connection.timeoutMs, connection.signal, connection.fetchImpl);
}

function versionOf(value: string | undefined): string {
  return String(value ?? '').replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 64) || 'local';
}

const ollamaShowCache = new Map<string, ModelMetadata>();

const ollama: ProviderAdapter = {
  kind: 'ollama',
  label: 'Ollama',
  async listModels(connection) {
    const tags = await get<{ models?: Array<{ name?: string; digest?: string; modified_at?: string }> }>(connection, '/api/tags');
    const entries = (Array.isArray(tags.models) ? tags.models : []).filter((entry) => typeof entry.name === 'string');
    return Promise.all(
      entries.map(async (entry) => {
        const name = entry.name as string;
        const cacheKey = `${connection.baseUrl}|${name}|${entry.digest ?? ''}`;
        let metadata = ollamaShowCache.get(cacheKey);
        if (!metadata) {
          try {
            metadata = parseOllamaShow(
              await get(connection, '/api/show', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ model: name })
              })
            );
            ollamaShowCache.set(cacheKey, metadata);
          } catch {
            // Older servers or a model being pulled: capabilities stay unknown.
            metadata = { toolCalling: undefined, vision: false, contextLength: undefined };
          }
        }
        return {
          id: name,
          version: versionOf(entry.modified_at || entry.digest),
          toolCalling: metadata.toolCalling,
          vision: metadata.vision,
          trainedContext: metadata.contextLength,
          runtimeContext: undefined
        };
      })
    );
  },
  // Ollama loads the model with whatever num_ctx we send, up to the model's limit.
  contextLength: (model, configured) => Math.min(model.trainedContext ?? Infinity, configured ?? DEFAULT_CONTEXT),
  chat: (request, sink, fetchImpl) => runOllamaChat({ ...request, includeUsage: undefined }, sink, fetchImpl)
};

const lmstudio: ProviderAdapter = {
  kind: 'lmstudio',
  label: 'LM Studio',
  async listModels(connection) {
    let lastError: unknown;
    // Prefer LM Studio's native REST API (tool support and loaded context), then fall back.
    for (const path of ['/api/v1/models', '/api/v0/models', '/v1/models']) {
      try {
        const json = await get<Parameters<typeof parseLmStudioModels>[0]>(connection, path);
        if (Array.isArray(json.models) || Array.isArray(json.data)) {
          return parseLmStudioModels(json).map((entry) => ({
            id: entry.id,
            version: 'local',
            toolCalling: entry.toolCalling,
            vision: entry.vision,
            trainedContext: undefined,
            runtimeContext: entry.contextLength
          }));
        }
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(`Could not list LM Studio models at ${connection.baseUrl}`);
  },
  // LM Studio fixes the context window when it loads the model; we can only report it.
  contextLength: (model) => model.runtimeContext ?? DEFAULT_CONTEXT,
  chat: (request, sink, fetchImpl) => runOpenAiChat({ ...request, numCtx: undefined, includeUsage: true }, sink, fetchImpl)
};

async function listOpenAiModels(connection: Connection, withProps: boolean): Promise<ProviderModel[]> {
  const listed = parseOpenAiModelList(await get<unknown>(connection, '/v1/models'));
  // A single-model llama-server's /props describes that model (running context,
  // template tool support, vision). In router mode it does not, and older builds
  // may not have /props at all.
  const props =
    withProps && listed.length === 1 ? await get<unknown>(connection, '/props').then(parseLlamaCppProps).catch(() => undefined) : undefined;
  return listed.map((entry) => ({
    id: entry.id,
    version: 'local',
    toolCalling: props?.toolCalling,
    vision: props?.vision || entry.vision,
    trainedContext: entry.contextLength,
    runtimeContext: entry.runtimeContextLength ?? props?.contextLength
  }));
}

function serverContext(model: ProviderModel, configured: number | undefined): number {
  return planServerContext({ configured, runtime: model.runtimeContext, trained: model.trainedContext });
}

const openai: ProviderAdapter = {
  kind: 'openai',
  label: 'OpenAI-compatible',
  listModels: (connection) => listOpenAiModels(connection, false),
  contextLength: serverContext,
  // Unknown servers may reject stream_options, so usage is not requested.
  chat: (request, sink, fetchImpl) => runOpenAiChat({ ...request, numCtx: undefined, includeUsage: false }, sink, fetchImpl)
};

const llamacpp: ProviderAdapter = {
  kind: 'llamacpp',
  label: 'llama.cpp',
  listModels: (connection) => listOpenAiModels(connection, true),
  contextLength: serverContext,
  chat: (request, sink, fetchImpl) => runOpenAiChat({ ...request, numCtx: undefined, includeUsage: true }, sink, fetchImpl)
};

export const PROVIDERS: Readonly<Record<ProviderKind, ProviderAdapter>> = { ollama, lmstudio, openai, llamacpp };

/** Forgets cached per-model metadata, e.g. after settings change. */
export function clearProviderCaches(): void {
  ollamaShowCache.clear();
}

export function providerFor(kind: ProviderKind): ProviderAdapter {
  return PROVIDERS[kind];
}
