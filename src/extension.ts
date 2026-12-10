import * as vscode from 'vscode';
import { ChatRequest, ChatSink, HttpError, fetchJson as fetchJsonGuarded, runOllamaChat, runOpenAiChat } from './backends/chat';
import { applyToolFilter, describeRequest } from './protocol/diagnostics';
import { needsConsent, validateEndpoint } from './protocol/endpoints';
import { NeutralMessage, NeutralPart } from './protocol/messages';
import {
  ChatModelVisibilityMode,
  LmStudioModel,
  ModelMetadata,
  parseLmStudioModels,
  parseOllamaShow,
  planContextWindow,
  resolveToolSupport
} from './protocol/metadata';

const PROVIDER_ID = 'bba-local-llm-bridge';
const CONFIG_SECTION = 'bbaLocalLlmBridge';
const CACHE_TTL_MS = 30_000;
const DEFAULT_CONTEXT_LENGTH = 32768;

let diagnosticOutput: vscode.OutputChannel | undefined;
let extensionContext: vscode.ExtensionContext | undefined;
const APPROVED_ORIGINS_KEY = 'approvedEndpointOrigins';
const LMSTUDIO_API_KEY_SECRET = 'bbaLocalLlmBridge.lmStudio.apiKey';
const DEFAULT_LMSTUDIO_API_KEY = 'lm-studio';
let diagnosticRequestId = 0;

/** Writes one JSON line to the Diagnostics output channel. Callers must pass no prompt or file content. */
function writeDiagnostic(entry: object): void {
  diagnosticOutput?.appendLine(`${new Date().toISOString()} ${JSON.stringify(entry)}`);
}

type ProviderName = 'ollama' | 'lmstudio';

interface ProviderConfig {
  defaultProvider: ProviderName;
  requestTimeoutMs: number;
  chatModelVisibility: ChatModelVisibilityMode;
  diagnosticToolFilter: string[];
  ollama: {
    enabled: boolean;
    baseUrl: string;
    contextLength: number;
    models: string[];
    toolCallingModels: string[];
  };
  lmStudio: {
    enabled: boolean;
    baseUrl: string;
    models: string[];
    toolCallingModels: string[];
  };
}

interface BackendConfig {
  provider: ProviderName;
  modelId: string;
  baseUrl: string;
  apiKey?: string;
}

interface DiscoveredModel {
  provider: ProviderName;
  modelId: string;
  version: string;
  toolSupport: { supported: boolean; reason: string };
  vision: boolean;
  window: { numCtx: number; maxInputTokens: number; maxOutputTokens: number };
}

interface FetchOptions {
  method: string;
  timeoutMs: number;
  token: vscode.CancellationToken;
  headers?: Record<string, string>;
  body?: string;
}

interface OllamaTagResponse {
  models?: Array<{
    name: string;
    modified_at?: string;
    digest?: string;
  }>;
}

export function activate(context: vscode.ExtensionContext): void {
  extensionContext = context;
  const provider = new LocalLlmChatProvider();
  diagnosticOutput = vscode.window.createOutputChannel('BBA LocalLLM Bridge Diagnostics');
  void migrateLmStudioApiKey(context);

  context.subscriptions.push(
    diagnosticOutput,
    provider,
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(CONFIG_SECTION)) {
        // Endpoints, context length and allowlists all change what discovery returns.
        provider.clearCache();
      }
    }),
    vscode.commands.registerCommand('bbaLocalLlmBridge.setLmStudioApiKey', () => setLmStudioApiKey(provider)),
    vscode.commands.registerCommand('bbaLocalLlmBridge.resetEndpointApprovals', async () => {
      await context.globalState.update(APPROVED_ORIGINS_KEY, []);
      provider.clearCache();
      await vscode.window.showInformationMessage('BBA LocalLLM Bridge will ask again before contacting any endpoint that is not on this machine.');
    }),
    vscode.commands.registerCommand('bbaLocalLlmBridge.showDiagnostics', () => diagnosticOutput?.show(true)),
    vscode.lm.registerLanguageModelChatProvider(PROVIDER_ID, provider),
    vscode.commands.registerCommand('bbaLocalLlmBridge.manageProvider', () => manageProvider()),
    vscode.commands.registerCommand('bbaLocalLlmBridge.refreshModels', async () => {
      provider.clearCache();
      await vscode.window.showInformationMessage(
        'BBA LocalLLM Bridge model cache cleared. Open the model picker again to rediscover models.'
      );
    }),
    vscode.commands.registerCommand('bbaLocalLlmBridge.inspectToolSupport', async () => {
      await inspectToolSupport(provider);
    }),
    vscode.commands.registerCommand('bbaLocalLlmBridge.configureChatVisibility', async () => {
      await configureChatVisibility(provider);
    })
  );
}

export function deactivate(): void {}

class LocalLlmChatProvider implements vscode.LanguageModelChatProvider, vscode.Disposable {
  private modelCache: vscode.LanguageModelChatInformation[] | undefined;
  private cacheTime = 0;
  private contextWindows = new Map<string, number>();
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeLanguageModelChatInformation = this.changeEmitter.event;

  clearCache(): void {
    this.modelCache = undefined;
    this.cacheTime = 0;
    ollamaShowCache.clear();
    this.changeEmitter.fire();
  }

  dispose(): void {
    this.changeEmitter.dispose();
  }

  async provideLanguageModelChatInformation(
    options: { silent: boolean },
    token: vscode.CancellationToken
  ): Promise<vscode.LanguageModelChatInformation[]> {
    const config = getConfig();
    const now = Date.now();

    if (this.modelCache && now - this.cacheTime < CACHE_TTL_MS) {
      return this.modelCache;
    }

    if (!config.ollama.enabled && !config.lmStudio.enabled) {
      if (!options.silent) {
        void vscode.window.showWarningMessage(
          'BBA LocalLLM Bridge is enabled, but both Ollama and LM Studio are turned off in settings.'
        );
      }
      return [];
    }

    const { discovered, errors } = await discoverModels(config, token, !options.silent);
    const models = discovered.map((entry) => toChatInformation(entry, config));
    this.contextWindows = new Map(discovered.map((entry) => [modelKey(entry), entry.window.numCtx]));

    if (!models.length && !options.silent && errors.length) {
      void vscode.window.showWarningMessage(
        `BBA LocalLLM Bridge could not discover any models. ${errors.join(' | ')}`
      );
    }

    this.modelCache = models;
    this.cacheTime = now;
    return models;
  }

  async provideLanguageModelChatResponse(
    model: vscode.LanguageModelChatInformation,
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    options: vscode.ProvideLanguageModelChatResponseOptions,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    token: vscode.CancellationToken
  ): Promise<void> {
    const config = getConfig();
    const backend = await getBackendForModel(model);
    const usable = getUsableTools(model, options.tools);
    const tools = applyToolFilter(usable, config.diagnosticToolFilter);
    const contextTokens = this.contextWindows.get(model.id);
    const abort = new AbortController();
    const subscription = token.onCancellationRequested(() => abort.abort());
    if (token.isCancellationRequested) {
      // Already cancelled: the backend sees an aborted signal and sends nothing.
      abort.abort();
    }
    const request: ChatRequest = {
      baseUrl: backend.baseUrl,
      modelId: backend.modelId,
      apiKey: backend.apiKey,
      messages: toNeutralMessages(messages),
      tools: tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })),
      toolMode: options.toolMode === vscode.LanguageModelChatToolMode.Required ? 'required' : 'auto',
      numCtx: backend.provider === 'ollama' ? contextTokens ?? config.ollama.contextLength : undefined,
      timeoutMs: config.requestTimeoutMs,
      signal: abort.signal
    };

    const requestId = ++diagnosticRequestId;
    const started = Date.now();
    let textChars = 0;
    const toolCallNames: string[] = [];
    writeDiagnostic({
      requestId,
      event: 'request',
      ...describeRequest({
        provider: backend.provider,
        modelId: backend.modelId,
        messages: request.messages,
        offeredToolCount: options.tools?.length ?? 0,
        tools: request.tools,
        toolMode: request.toolMode,
        numCtx: contextTokens
      })
    });

    const sink: ChatSink = {
      text: (value) => {
        textChars += value.length;
        progress.report(new vscode.LanguageModelTextPart(value));
      },
      toolCall: (id, name, input) => {
        toolCallNames.push(name);
        progress.report(new vscode.LanguageModelToolCallPart(id, name, input));
      }
    };
    try {
      if (backend.provider === 'ollama') {
        await runOllamaChat(request, sink);
      } else {
        await runOpenAiChat(request, sink);
      }
      writeDiagnostic({ requestId, event: 'complete', durationMs: Date.now() - started, textChars, toolCallNames });
    } catch (error) {
      writeDiagnostic({
        requestId,
        event: 'error',
        durationMs: Date.now() - started,
        errorType: error instanceof Error ? error.name : typeof error,
        httpStatus: error instanceof HttpError ? error.status : undefined,
        cancelled: token.isCancellationRequested,
        textChars,
        toolCallNames
      });
      throw error;
    } finally {
      subscription.dispose();
    }
  }

  async provideTokenCount(
    _model: vscode.LanguageModelChatInformation,
    text: string | vscode.LanguageModelChatRequestMessage,
    _token: vscode.CancellationToken
  ): Promise<number> {
    void _token;
    const serialized = typeof text === 'string' ? text : JSON.stringify(text);
    return Math.max(1, Math.ceil(serialized.length / 4));
  }
}

async function manageProvider(): Promise<void> {
  const config = getConfig();
  const action = await vscode.window.showQuickPick(
    [
      {
        label: 'Open Settings',
        detail: 'Edit BBA LocalLLM Bridge endpoints and model allowlists.'
      },
      {
        label: `Set preferred provider (${config.defaultProvider})`,
        detail: 'Choose which provider to present first in this extension.'
      },
      {
        label: 'Refresh discovered models',
        detail: 'Clear the cached model list and rediscover on next use.'
      },
      {
        label: 'Inspect tool support',
        detail: 'See which discovered models are considered tool-capable and why.'
      },
      {
        label: 'Configure chat visibility',
        detail: 'Choose whether local models should appear in Chat more aggressively or more strictly.'
      }
    ],
    { placeHolder: 'Manage BBA LocalLLM Bridge' }
  );

  if (!action) {
    return;
  }

  if (action.label === 'Open Settings') {
    await vscode.commands.executeCommand(
      'workbench.action.openSettings',
      '@ext:amitworx.bba-localllm-bridge'
    );
    return;
  }

  if (action.label === 'Refresh discovered models') {
    await vscode.commands.executeCommand('bbaLocalLlmBridge.refreshModels');
    return;
  }

  if (action.label === 'Inspect tool support') {
    await vscode.commands.executeCommand('bbaLocalLlmBridge.inspectToolSupport');
    return;
  }

  if (action.label === 'Configure chat visibility') {
    await vscode.commands.executeCommand('bbaLocalLlmBridge.configureChatVisibility');
    return;
  }

  const nextProvider = await vscode.window.showQuickPick(
    [
      { label: 'ollama', detail: 'Use Ollama as the primary local provider.' },
      { label: 'lmstudio', detail: 'Use LM Studio as the primary local provider.' }
    ],
    { placeHolder: 'Select the preferred provider' }
  );

  if (!nextProvider) {
    return;
  }

  await vscode.workspace
    .getConfiguration()
    .update(`${CONFIG_SECTION}.defaultProvider`, nextProvider.label, vscode.ConfigurationTarget.Global);

  await vscode.window.showInformationMessage(
    `BBA LocalLLM Bridge preferred provider set to ${nextProvider.label}.`
  );
}

function getConfig(): ProviderConfig {
  const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
  return {
    defaultProvider: config.get<ProviderName>('defaultProvider', 'ollama'),
    requestTimeoutMs: config.get<number>('requestTimeoutMs', 120000),
    chatModelVisibility: config.get<ChatModelVisibilityMode>('chatModelVisibility', 'balanced'),
    diagnosticToolFilter: config.get<string[]>('diagnosticToolFilter', []),
    ollama: {
      enabled: config.get<boolean>('ollama.enabled', true),
      baseUrl: config.get<string>('ollama.baseUrl', 'http://127.0.0.1:11434'),
      contextLength: config.get<number>('ollama.contextLength', DEFAULT_CONTEXT_LENGTH),
      models: config.get<string[]>('ollama.models', []),
      toolCallingModels: config.get<string[]>('ollama.toolCallingModels', [])
    },
    lmStudio: {
      enabled: config.get<boolean>('lmStudio.enabled', true),
      baseUrl: config.get<string>('lmStudio.baseUrl', 'http://127.0.0.1:1234'),
      models: config.get<string[]>('lmStudio.models', []),
      toolCallingModels: config.get<string[]>('lmStudio.toolCallingModels', [])
    }
  };
}

async function getBackendForModel(model: vscode.LanguageModelChatInformation): Promise<BackendConfig> {
  const config = getConfig();
  const [provider, ...rest] = model.id.split('::');
  const modelId = rest.join('::');

  if (provider === 'ollama') {
    return { provider, modelId, baseUrl: await endpointFor('ollama', config, true) };
  }

  return {
    provider: 'lmstudio',
    modelId,
    baseUrl: await endpointFor('lmstudio', config, true),
    apiKey: await getLmStudioApiKey()
  };
}

/**
 * Validates the configured endpoint and, for anything not on this machine,
 * requires the user's one-time approval before prompts or code are sent there.
 */
async function endpointFor(provider: ProviderName, config: ProviderConfig, interactive: boolean): Promise<string> {
  const label = provider === 'ollama' ? 'Ollama' : 'LM Studio';
  const setting = `${CONFIG_SECTION}.${provider === 'ollama' ? 'ollama' : 'lmStudio'}.baseUrl`;
  const endpoint = validateEndpoint(provider === 'ollama' ? config.ollama.baseUrl : config.lmStudio.baseUrl);
  const approved = extensionContext?.globalState.get<string[]>(APPROVED_ORIGINS_KEY, []) ?? [];
  if (!needsConsent(endpoint, approved)) {
    return endpoint.baseUrl;
  }
  if (!interactive) {
    throw new Error(`${label} endpoint ${endpoint.origin} is not on this machine and has not been approved yet. Open the model picker or run Refresh Models to review it.`);
  }
  const where = endpoint.kind === 'private' ? 'a device on your local network' : 'a server outside your network';
  const choice = await vscode.window.showWarningMessage(
    `Allow BBA LocalLLM Bridge to send prompts and code to ${endpoint.origin}?`,
    {
      modal: true,
      detail: `${label} is configured (${setting}) to use ${where}. Your chat messages, attached files and tool results will be sent there. Only allow servers you control.`
    },
    'Allow'
  );
  if (choice !== 'Allow') {
    throw new Error(`${label} endpoint ${endpoint.origin} was not approved, so nothing was sent.`);
  }
  await extensionContext?.globalState.update(APPROVED_ORIGINS_KEY, [...approved, endpoint.origin]);
  return endpoint.baseUrl;
}

async function getLmStudioApiKey(): Promise<string> {
  const stored = await extensionContext?.secrets.get(LMSTUDIO_API_KEY_SECRET);
  return stored || DEFAULT_LMSTUDIO_API_KEY;
}

/** Moves a real API key out of plain-text settings into SecretStorage (one time). */
async function migrateLmStudioApiKey(context: vscode.ExtensionContext): Promise<void> {
  const inspected = vscode.workspace.getConfiguration(CONFIG_SECTION).inspect<string>('lmStudio.apiKey');
  const value = inspected?.globalValue;
  if (!value || value === DEFAULT_LMSTUDIO_API_KEY) {
    return;
  }
  await context.secrets.store(LMSTUDIO_API_KEY_SECRET, value);
  await vscode.workspace.getConfiguration(CONFIG_SECTION).update('lmStudio.apiKey', undefined, vscode.ConfigurationTarget.Global);
  void vscode.window.showInformationMessage(
    'BBA LocalLLM Bridge moved your LM Studio API key from settings into VS Code secret storage. Use "Set LM Studio API Key" to change it.'
  );
}

async function setLmStudioApiKey(provider: LocalLlmChatProvider): Promise<void> {
  const value = await vscode.window.showInputBox({
    title: 'LM Studio API key',
    prompt: 'Stored in VS Code secret storage, not in settings. Leave empty to remove it.',
    password: true,
    ignoreFocusOut: true
  });
  if (value === undefined) {
    return;
  }
  if (value) {
    await extensionContext?.secrets.store(LMSTUDIO_API_KEY_SECRET, value);
  } else {
    await extensionContext?.secrets.delete(LMSTUDIO_API_KEY_SECRET);
  }
  provider.clearCache();
  await vscode.window.showInformationMessage(value ? 'LM Studio API key saved.' : 'LM Studio API key removed.');
}

function modelKey(entry: { provider: ProviderName; modelId: string }): string {
  return `${entry.provider}::${entry.modelId}`;
}

function toChatInformation(entry: DiscoveredModel, config: ProviderConfig): vscode.LanguageModelChatInformation {
  const isOllama = entry.provider === 'ollama';
  const baseUrl = safeOrigin(isOllama ? config.ollama.baseUrl : config.lmStudio.baseUrl);
  return {
    id: modelKey(entry),
    name: entry.modelId,
    family: guessFamily(entry.modelId),
    version: entry.version,
    maxInputTokens: entry.window.maxInputTokens,
    maxOutputTokens: entry.window.maxOutputTokens,
    tooltip: `${isOllama ? 'Ollama' : 'LM Studio'} (${baseUrl}), context ${entry.window.numCtx} tokens`,
    detail: isOllama ? 'Local Ollama model' : 'Local LM Studio model',
    capabilities: {
      imageInput: false,
      toolCalling: entry.toolSupport.supported
    }
  };
}

async function discoverModels(
  config: ProviderConfig,
  token: vscode.CancellationToken,
  interactive: boolean
): Promise<{ discovered: DiscoveredModel[]; errors: string[] }> {
  const tasks: Promise<DiscoveredModel[]>[] = [];
  if (config.ollama.enabled) {
    tasks.push(endpointFor('ollama', config, interactive).then((baseUrl) => discoverOllamaModels(config, baseUrl, token)));
  }
  if (config.lmStudio.enabled) {
    tasks.push(endpointFor('lmstudio', config, interactive).then((baseUrl) => discoverLmStudioModels(config, baseUrl, token)));
  }
  const results = await Promise.allSettled(tasks);
  const discovered: DiscoveredModel[] = [];
  const errors: string[] = [];
  for (const result of results) {
    if (result.status === 'fulfilled') {
      discovered.push(...result.value);
    } else {
      errors.push(String(result.reason instanceof Error ? result.reason.message : result.reason));
    }
  }
  return { discovered, errors };
}

const ollamaShowCache = new Map<string, ModelMetadata>();

async function discoverOllamaModels(config: ProviderConfig, baseUrl: string, token: vscode.CancellationToken): Promise<DiscoveredModel[]> {
  const response = await fetchJson<OllamaTagResponse>(`${baseUrl}/api/tags`, {
    method: 'GET',
    timeoutMs: config.requestTimeoutMs,
    token
  });

  const configured = new Set(config.ollama.models || []);
  const models = (Array.isArray(response.models) ? response.models : []).filter(
    (entry) => !configured.size || configured.has(entry.name)
  );

  return Promise.all(
    models.map(async (entry) => {
      const metadata = await getOllamaMetadata(baseUrl, entry.name, entry.digest, config, token);
      return {
        provider: 'ollama' as const,
        modelId: entry.name,
        version: sanitizeVersion(entry.modified_at || entry.digest || 'local'),
        toolSupport: resolveToolSupport({
          modelId: entry.name,
          allowlist: config.ollama.toolCallingModels,
          metadata: metadata.toolCalling,
          visibilityMode: config.chatModelVisibility
        }),
        vision: metadata.vision,
        window: planContextWindow({ modelContextLength: metadata.contextLength, configured: config.ollama.contextLength })
      };
    })
  );
}

async function getOllamaMetadata(
  baseUrl: string,
  name: string,
  digest: string | undefined,
  config: ProviderConfig,
  token: vscode.CancellationToken
): Promise<ModelMetadata> {
  const cacheKey = `${baseUrl}|${name}|${digest || ''}`;
  const cached = ollamaShowCache.get(cacheKey);
  if (cached) {
    return cached;
  }
  try {
    const show = await fetchJson<Parameters<typeof parseOllamaShow>[0]>(`${baseUrl}/api/show`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: name }),
      timeoutMs: config.requestTimeoutMs,
      token
    });
    const metadata = parseOllamaShow(show);
    ollamaShowCache.set(cacheKey, metadata);
    return metadata;
  } catch {
    return { toolCalling: undefined, vision: false, contextLength: undefined };
  }
}

async function discoverLmStudioModels(config: ProviderConfig, baseUrl: string, token: vscode.CancellationToken): Promise<DiscoveredModel[]> {
  const headers = { Authorization: `Bearer ${await getLmStudioApiKey()}` };
  let models: LmStudioModel[] | undefined;
  let lastError: unknown;
  // Prefer LM Studio's native REST API (tool support + context length), then fall back.
  for (const path of ['/api/v1/models', '/api/v0/models', '/v1/models']) {
    try {
      const json = await fetchJson<Parameters<typeof parseLmStudioModels>[0]>(`${baseUrl}${path}`, {
        method: 'GET',
        headers,
        timeoutMs: config.requestTimeoutMs,
        token
      });
      if (Array.isArray(json.models) || Array.isArray(json.data)) {
        models = parseLmStudioModels(json);
        break;
      }
    } catch (error) {
      lastError = error;
    }
  }
  if (!models) {
    throw lastError instanceof Error ? lastError : new Error(`Could not list LM Studio models at ${baseUrl}`);
  }

  const configured = new Set(config.lmStudio.models || []);
  return models
    .filter((entry) => !configured.size || configured.has(entry.id))
    .map((entry) => ({
      provider: 'lmstudio' as const,
      modelId: entry.id,
      version: 'local',
      toolSupport: resolveToolSupport({
        modelId: entry.id,
        allowlist: config.lmStudio.toolCallingModels,
        metadata: entry.toolCalling,
        visibilityMode: config.chatModelVisibility
      }),
      vision: entry.vision,
      // LM Studio fixes the context window when it loads the model; we can only report it.
      window: planContextWindow({
        modelContextLength: entry.contextLength,
        configured: entry.contextLength ?? DEFAULT_CONTEXT_LENGTH
      })
    }));
}

function toNeutralMessages(
  messages: readonly vscode.LanguageModelChatRequestMessage[]
): NeutralMessage[] {
  return messages.map((message) => {
    const parts: NeutralPart[] = [];
    for (const part of message.content) {
      if (part instanceof vscode.LanguageModelTextPart) {
        parts.push({ kind: 'text', text: part.value });
      } else if (part instanceof vscode.LanguageModelToolCallPart) {
        parts.push({ kind: 'toolCall', callId: part.callId, name: part.name, input: part.input });
      } else if (part instanceof vscode.LanguageModelToolResultPart) {
        parts.push({ kind: 'toolResult', callId: part.callId, content: toolResultToText(part.content) });
      }
    }
    return { role: convertRole(message.role), parts };
  });
}

function toolResultToText(content: readonly unknown[]): string {
  return content
    .map((entry) => {
      if (entry instanceof vscode.LanguageModelTextPart) {
        return entry.value;
      }
      if (typeof entry === 'string') {
        return entry;
      }
      if (entry instanceof vscode.LanguageModelDataPart) {
        return entry.mimeType.startsWith('text/') || entry.mimeType.includes('json')
          ? new TextDecoder().decode(entry.data)
          : `[${entry.mimeType} data omitted]`;
      }
      const value = (entry as { value?: unknown } | undefined)?.value;
      return typeof value === 'string' ? value : JSON.stringify(entry);
    })
    .join('\n');
}

function convertRole(role: vscode.LanguageModelChatMessageRole): NeutralMessage['role'] {
  if (role === vscode.LanguageModelChatMessageRole.Assistant) {
    return 'assistant';
  }
  if (role === vscode.LanguageModelChatMessageRole.User) {
    return 'user';
  }
  return 'system';
}

function getUsableTools(
  model: vscode.LanguageModelChatInformation,
  tools: readonly vscode.LanguageModelChatTool[] | undefined
): readonly vscode.LanguageModelChatTool[] {
  if (!model.capabilities.toolCalling || !tools?.length) {
    return [];
  }
  return tools;
}

async function inspectToolSupport(provider: LocalLlmChatProvider): Promise<void> {
  provider.clearCache();
  const cancellation = new vscode.CancellationTokenSource();
  let diagnostics: DiscoveredModel[];
  try {
    diagnostics = (await discoverModels(getConfig(), cancellation.token, true)).discovered;
  } finally {
    cancellation.dispose();
  }

  if (!diagnostics.length) {
    await vscode.window.showWarningMessage(
      'BBA LocalLLM Bridge could not discover any models to inspect. Make sure Ollama or LM Studio is running.'
    );
    return;
  }

  const picked = await vscode.window.showQuickPick(
    diagnostics.map((item) => ({
      label: `${item.provider === 'ollama' ? 'Ollama' : 'LM Studio'}: ${item.modelId}`,
      description: `${item.toolSupport.supported ? 'Tool calling: supported' : 'Tool calling: not advertised'} · context ${item.window.numCtx}`,
      detail: item.toolSupport.reason,
      item
    })),
    {
      placeHolder: 'Inspect discovered model tool support'
    }
  );

  if (!picked) {
    return;
  }

  await vscode.window.showInformationMessage(
    `${picked.item.modelId} (${picked.item.provider}) ${picked.item.toolSupport.supported ? 'supports' : 'does not advertise'} tool calling. ${picked.item.toolSupport.reason} Context window: ${picked.item.window.numCtx} tokens.`
  );
}

async function fetchJson<T>(url: string, options: FetchOptions): Promise<T> {
  const abort = new AbortController();
  const subscription = options.token.onCancellationRequested(() => abort.abort());
  try {
    return await fetchJsonGuarded<T>(
      url,
      { method: options.method, headers: options.headers, body: options.body },
      options.timeoutMs,
      abort.signal
    );
  } finally {
    subscription.dispose();
  }
}

async function configureChatVisibility(provider: LocalLlmChatProvider): Promise<void> {
  const current = getConfig().chatModelVisibility;
  const picked = await vscode.window.showQuickPick(
    [
      {
        label: 'Balanced (Recommended)',
        value: 'balanced',
        detail: 'Use tool support reported by Ollama/LM Studio; when a server reports nothing, assume the model can call tools.'
      },
      {
        label: 'Strict',
        value: 'strict',
        detail: 'Only advertise tool calling when the server reports it or the model is allowlisted.'
      },
      {
        label: 'All Chat Models',
        value: 'all-chat-models',
        detail: 'Advertise every non-embedding model in Chat. Most permissive, but some models may be flaky in tool-heavy flows.'
      }
    ],
    {
      placeHolder: `Current mode: ${current}`
    }
  );

  if (!picked) {
    return;
  }

  await vscode.workspace
    .getConfiguration()
    .update(`${CONFIG_SECTION}.chatModelVisibility`, picked.value, vscode.ConfigurationTarget.Global);

  provider.clearCache();
  await vscode.window.showInformationMessage(
    `BBA LocalLLM Bridge chat visibility set to ${picked.value}. Refresh the model picker or reload Chat if needed.`
  );
}

function guessFamily(modelName: string): string {
  const value = String(modelName || 'local').toLowerCase();
  if (value.includes('llama')) {
    return 'llama';
  }
  if (value.includes('qwen')) {
    return 'qwen';
  }
  if (value.includes('mistral')) {
    return 'mistral';
  }
  if (value.includes('gemma')) {
    return 'gemma';
  }
  return 'local';
}

function sanitizeVersion(value: string | number): string {
  return String(value).replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 64) || 'local';
}

function safeOrigin(value: string): string {
  try {
    return validateEndpoint(value).baseUrl;
  } catch {
    return 'invalid endpoint';
  }
}

