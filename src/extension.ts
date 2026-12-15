import * as vscode from 'vscode';
import { ChatRequest, ChatSink, ChatUsage, HttpError, fetchJson as fetchJsonGuarded, runOllamaChat, runOpenAiChat } from './backends/chat';
import { applyToolFilter, describeRequest } from './protocol/diagnostics';
import { needsConsent, validateEndpoint } from './protocol/endpoints';
import { NeutralMessage, NeutralPart } from './protocol/messages';
import { formatStatus, summarizeRequest } from './protocol/metrics';
import { recommendationsFor } from './protocol/recommendations';
import { MESSAGE_OVERHEAD_TOKENS, TokenCalibration, TokenPart, estimatePartTokens, estimateRequestTokens, estimateTextTokens } from './protocol/tokens';
import {
  ChatModelVisibilityMode,
  LmStudioModel,
  ModelMetadata,
  parseLmStudioModels,
  parseOllamaShow,
  planContextWindow,
  resolveToolSupport
} from './protocol/metadata';
import {
  ServerProfile,
  decodeModelKey,
  encodeModelKey,
  parseLlamaCppProps,
  parseOpenAiModelList,
  parseServerProfiles,
  planServerContext,
  profileIdFor,
  serverKindLabel,
  nextHiddenModels,
  addServerEntry,
  removeServerEntry,
  displayModelName
} from './protocol/servers';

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
let statusItem: vscode.StatusBarItem | undefined;
const calibration = new TokenCalibration();

/** Writes one JSON line to the Diagnostics output channel. Callers must pass no prompt or file content. */
function writeDiagnostic(entry: object): void {
  diagnosticOutput?.appendLine(`${new Date().toISOString()} ${JSON.stringify(entry)}`);
}

type ProviderName = 'ollama' | 'lmstudio';
/** 'ollama', 'lmstudio' or 'server:<profile id>'. */
type SourceKey = string;
const SERVER_PREFIX = 'server:';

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
  servers: ServerProfile[];
  serverErrors: string[];
  hiddenModels: string[];
  showStatusBar: boolean;
}

interface BackendConfig {
  /** Wire protocol: Ollama's native API or the OpenAI-compatible one. */
  api: 'ollama' | 'openai';
  source: SourceKey;
  modelId: string;
  baseUrl: string;
  apiKey?: string;
  /** The server is known to accept stream_options.include_usage. */
  includeUsage: boolean;
}

interface DiscoveredModel {
  source: SourceKey;
  sourceLabel: string;
  /** Server origin, shown in the model tooltip. */
  origin: string;
  modelId: string;
  version: string;
  toolSupport: { supported: boolean; reason: string };
  vision: boolean;
  window: { numCtx: number; maxInputTokens: number; maxOutputTokens: number };
  /** Context the model was trained for, when the server reports it. */
  trainedContext?: number;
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
  statusItem = vscode.window.createStatusBarItem('bbaLocalLlmBridge.lastRequest', vscode.StatusBarAlignment.Right, 100);
  statusItem.name = 'BBA LocalLLM Bridge: last request';
  statusItem.command = 'bbaLocalLlmBridge.showDiagnostics';
  context.subscriptions.push(statusItem);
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
    vscode.commands.registerCommand('bbaLocalLlmBridge.manageModels', () => manageModels(provider)),
    vscode.commands.registerCommand('bbaLocalLlmBridge.addServer', () => addServer(provider)),
    vscode.commands.registerCommand('bbaLocalLlmBridge.removeServer', () => removeServer(provider)),
    vscode.commands.registerCommand('bbaLocalLlmBridge.setServerApiKey', () => setServerApiKey(provider)),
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

    if (!options.silent && config.serverErrors.length) {
      void vscode.window.showWarningMessage(
        `BBA LocalLLM Bridge skipped invalid entries in the servers setting: ${config.serverErrors.join(' | ')}`
      );
    }

    if (!config.ollama.enabled && !config.lmStudio.enabled && !config.servers.some((server) => server.enabled)) {
      if (!options.silent) {
        void vscode.window.showWarningMessage(
          'BBA LocalLLM Bridge is enabled, but Ollama, LM Studio and all custom servers are turned off in settings.'
        );
      }
      return [];
    }

    const { discovered, errors } = await discoverModels(config, token, !options.silent);
    const hidden = new Set(config.hiddenModels);
    const visible = discovered.filter((entry) => !hidden.has(modelKey(entry)));
    const models = visible.map((entry) => toChatInformation(entry));
    this.contextWindows = new Map(visible.map((entry) => [modelKey(entry), entry.window.numCtx]));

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
      numCtx: backend.api === 'ollama' ? contextTokens ?? config.ollama.contextLength : undefined,
      timeoutMs: config.requestTimeoutMs,
      signal: abort.signal
    };

    request.includeUsage = backend.includeUsage;
    const requestId = ++diagnosticRequestId;
    const started = Date.now();
    let firstOutputAt: number | undefined;
    let textChars = 0;
    let outputTokens = 0;
    let usage: ChatUsage | undefined;
    const estimatedPromptTokens = estimateRequestTokens(request.messages, request.tools);
    const toolCallNames: string[] = [];
    writeDiagnostic({
      requestId,
      event: 'request',
      ...describeRequest({
        provider: backend.source,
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
        firstOutputAt ??= Date.now();
        textChars += value.length;
        outputTokens += estimateTextTokens(value);
        progress.report(new vscode.LanguageModelTextPart(value));
      },
      toolCall: (id, name, input) => {
        firstOutputAt ??= Date.now();
        toolCallNames.push(name);
        outputTokens += estimatePartTokens({ kind: 'toolCall', name, input });
        progress.report(new vscode.LanguageModelToolCallPart(id, name, input));
      },
      usage: (value) => {
        usage = value;
      }
    };
    try {
      if (backend.api === 'ollama') {
        await runOllamaChat(request, sink);
      } else {
        await runOpenAiChat(request, sink);
      }
      calibration.record(model.id, estimatedPromptTokens, usage?.promptTokens);
      const summary = summarizeRequest({
        started,
        firstOutputAt,
        finished: Date.now(),
        usage,
        estimatedPromptTokens,
        estimatedOutputTokens: outputTokens,
        contextTokens
      });
      showRequestStatus(displayModelName(backend.modelId), summary, config.showStatusBar);
      writeDiagnostic({
        requestId,
        event: 'complete',
        durationMs: summary.totalMs,
        textChars,
        toolCallNames,
        estimatedPromptTokens,
        promptTokens: summary.promptTokens,
        completionTokens: summary.completionTokens,
        tokenCountsFromServer: summary.fromServer,
        timeToFirstOutputMs: summary.timeToFirstOutputMs,
        tokensPerSecond: summary.tokensPerSecond,
        contextUsedPercent: summary.contextUsedPercent
      });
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
    model: vscode.LanguageModelChatInformation,
    text: string | vscode.LanguageModelChatRequestMessage,
    _token: vscode.CancellationToken
  ): Promise<number> {
    void _token;
    const estimate =
      typeof text === 'string'
        ? estimateTextTokens(text)
        : MESSAGE_OVERHEAD_TOKENS + toTokenParts(text.content).reduce((sum, part) => sum + estimatePartTokens(part), 0);
    return Math.max(1, Math.ceil(estimate * calibration.factor(model.id)));
  }
}

async function manageProvider(): Promise<void> {
  const config = getConfig();
  const action = await vscode.window.showQuickPick(
    [
      {
        label: 'Manage models',
        detail: 'See every model from every server, with tools, context and status; choose which appear in the picker.'
      },
      {
        label: 'Add server',
        detail: 'Add a llama.cpp or other OpenAI-compatible server.'
      },
      {
        label: 'Remove server',
        detail: 'Remove a custom server and its stored API key.'
      },
      {
        label: 'Set server API key',
        detail: 'Store an API key for a custom server in VS Code secret storage.'
      },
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

  const commandFor: Record<string, string> = {
    'Manage models': 'bbaLocalLlmBridge.manageModels',
    'Add server': 'bbaLocalLlmBridge.addServer',
    'Remove server': 'bbaLocalLlmBridge.removeServer',
    'Set server API key': 'bbaLocalLlmBridge.setServerApiKey'
  };
  if (commandFor[action.label]) {
    await vscode.commands.executeCommand(commandFor[action.label]);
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
    },
    ...serverSettings(config.get<unknown>('servers', [])),
    hiddenModels: config.get<string[]>('hiddenModels', []),
    showStatusBar: config.get<boolean>('showStatusBar', true)
  };
}

function serverSettings(raw: unknown): { servers: ServerProfile[]; serverErrors: string[] } {
  const { profiles, errors } = parseServerProfiles(raw);
  return { servers: profiles, serverErrors: errors };
}

function serverFor(config: ProviderConfig, source: SourceKey): ServerProfile | undefined {
  return source.startsWith(SERVER_PREFIX)
    ? config.servers.find((server) => server.id === source.slice(SERVER_PREFIX.length))
    : undefined;
}

async function getBackendForModel(model: vscode.LanguageModelChatInformation): Promise<BackendConfig> {
  const config = getConfig();
  const { source, modelId } = decodeModelKey(model.id);

  if (source === 'ollama') {
    return { api: 'ollama', source, modelId, baseUrl: await endpointFor(ollamaEndpoint(config), true), includeUsage: false };
  }
  if (source === 'lmstudio') {
    return {
      api: 'openai',
      source,
      modelId,
      baseUrl: await endpointFor(lmStudioEndpoint(config), true),
      apiKey: await getLmStudioApiKey(),
      includeUsage: true
    };
  }
  const server = serverFor(config, source);
  if (!server || !server.enabled) {
    throw new Error(`The server for model "${modelId}" is no longer configured or is disabled. Pick another model.`);
  }
  return {
    api: 'openai',
    source,
    modelId,
    baseUrl: await endpointFor(serverEndpoint(server), true),
    apiKey: await getServerApiKey(server),
    // llama-server supports include_usage; unknown servers might reject the field.
    includeUsage: server.kind === 'llamacpp'
  };
}

interface EndpointSetting {
  label: string;
  setting: string;
  url: string;
}

function ollamaEndpoint(config: ProviderConfig): EndpointSetting {
  return { label: 'Ollama', setting: `${CONFIG_SECTION}.ollama.baseUrl`, url: config.ollama.baseUrl };
}

function lmStudioEndpoint(config: ProviderConfig): EndpointSetting {
  return { label: 'LM Studio', setting: `${CONFIG_SECTION}.lmStudio.baseUrl`, url: config.lmStudio.baseUrl };
}

function serverEndpoint(server: ServerProfile): EndpointSetting {
  return { label: `Server "${server.name}"`, setting: `${CONFIG_SECTION}.servers`, url: server.baseUrl };
}

/**
 * Validates the configured endpoint and, for anything not on this machine,
 * requires the user's one-time approval before prompts or code are sent there.
 */
async function endpointFor(target: EndpointSetting, interactive: boolean): Promise<string> {
  const { label, setting } = target;
  const endpoint = validateEndpoint(target.url);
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

function showRequestStatus(modelName: string, summary: ReturnType<typeof summarizeRequest>, enabled: boolean): void {
  if (!statusItem) {
    return;
  }
  if (!enabled) {
    statusItem.hide();
    return;
  }
  const status = formatStatus(modelName, summary);
  statusItem.text = status.text;
  statusItem.tooltip = `${status.tooltip}\nClick to open the diagnostics log.`;
  statusItem.backgroundColor = status.warning ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
  statusItem.show();
}

/** Token-countable view of VS Code message parts. Images count as a fixed budget, never by byte size. */
function toTokenParts(content: readonly unknown[]): TokenPart[] {
  const parts: TokenPart[] = [];
  for (const part of content) {
    if (part instanceof vscode.LanguageModelTextPart) {
      parts.push({ kind: 'text', text: part.value });
    } else if (part instanceof vscode.LanguageModelToolCallPart) {
      parts.push({ kind: 'toolCall', name: part.name, input: part.input });
    } else if (part instanceof vscode.LanguageModelToolResultPart) {
      parts.push(...toTokenParts(part.content));
    } else if (part instanceof vscode.LanguageModelDataPart) {
      parts.push(
        part.mimeType.startsWith('image/')
          ? { kind: 'image', byteLength: part.data.byteLength }
          : { kind: 'text', text: part.mimeType.startsWith('text/') || part.mimeType.includes('json') ? new TextDecoder().decode(part.data) : '' }
      );
    } else if (typeof part === 'string') {
      parts.push({ kind: 'text', text: part });
    }
  }
  return parts;
}

function serverSecretKey(server: ServerProfile): string {
  return `bbaLocalLlmBridge.server.${server.id}.apiKey`;
}

async function getServerApiKey(server: ServerProfile): Promise<string | undefined> {
  return (await extensionContext?.secrets.get(serverSecretKey(server))) || undefined;
}

function modelKey(entry: { source: SourceKey; modelId: string }): string {
  return encodeModelKey(entry.source, entry.modelId);
}

function toChatInformation(entry: DiscoveredModel): vscode.LanguageModelChatInformation {
  return {
    id: modelKey(entry),
    name: displayModelName(entry.modelId),
    family: guessFamily(entry.modelId),
    version: entry.version,
    maxInputTokens: entry.window.maxInputTokens,
    maxOutputTokens: entry.window.maxOutputTokens,
    tooltip: [`${entry.sourceLabel} (${entry.origin}), context ${entry.window.numCtx} tokens`, ...adviceFor(entry)].join('\n'),
    detail: entry.sourceLabel,
    capabilities: {
      imageInput: entry.vision,
      toolCalling: entry.toolSupport.supported
    }
  };
}

interface SourceStatus {
  source: SourceKey;
  label: string;
  origin: string;
  modelCount: number;
  error?: string;
}

async function discoverModels(
  config: ProviderConfig,
  token: vscode.CancellationToken,
  interactive: boolean
): Promise<{ discovered: DiscoveredModel[]; errors: string[]; statuses: SourceStatus[] }> {
  const tasks: Array<{ source: SourceKey; label: string; url: string; run: Promise<DiscoveredModel[]> }> = [];
  if (config.ollama.enabled) {
    const target = ollamaEndpoint(config);
    tasks.push({
      source: 'ollama',
      label: 'Ollama',
      url: target.url,
      run: endpointFor(target, interactive).then((baseUrl) => discoverOllamaModels(config, baseUrl, token))
    });
  }
  if (config.lmStudio.enabled) {
    const target = lmStudioEndpoint(config);
    tasks.push({
      source: 'lmstudio',
      label: 'LM Studio',
      url: target.url,
      run: endpointFor(target, interactive).then((baseUrl) => discoverLmStudioModels(config, baseUrl, token))
    });
  }
  for (const server of config.servers.filter((entry) => entry.enabled)) {
    tasks.push({
      source: `${SERVER_PREFIX}${server.id}`,
      label: `${server.name} (${serverKindLabel(server.kind)})`,
      url: server.baseUrl,
      run: endpointFor(serverEndpoint(server), interactive).then((baseUrl) => discoverServerModels(config, server, baseUrl, token))
    });
  }
  const results = await Promise.allSettled(tasks.map((task) => task.run));
  const discovered: DiscoveredModel[] = [];
  const errors: string[] = [];
  const statuses: SourceStatus[] = [];
  results.forEach((result, index) => {
    const task = tasks[index];
    const status: SourceStatus = { source: task.source, label: task.label, origin: safeOrigin(task.url), modelCount: 0 };
    if (result.status === 'fulfilled') {
      discovered.push(...result.value);
      status.modelCount = result.value.length;
    } else {
      status.error = String(result.reason instanceof Error ? result.reason.message : result.reason);
      errors.push(`${task.label}: ${status.error}`);
    }
    statuses.push(status);
  });
  return { discovered, errors, statuses };
}

async function discoverServerModels(
  config: ProviderConfig,
  server: ServerProfile,
  baseUrl: string,
  token: vscode.CancellationToken
): Promise<DiscoveredModel[]> {
  const apiKey = await getServerApiKey(server);
  const headers: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  const listed = parseOpenAiModelList(
    await fetchJson<unknown>(`${baseUrl}/v1/models`, { method: 'GET', headers, timeoutMs: config.requestTimeoutMs, token })
  );
  // llama-server reports the context it was started with and whether its chat
  // template handles tools. Older builds or other servers may not have /props.
  let props: ModelMetadata | undefined;
  if (server.kind === 'llamacpp') {
    props = await fetchJson<unknown>(`${baseUrl}/props`, { method: 'GET', headers, timeoutMs: config.requestTimeoutMs, token })
      .then(parseLlamaCppProps)
      .catch(() => undefined);
  }
  const allowed = new Set(server.models);
  const source = `${SERVER_PREFIX}${server.id}`;
  const sourceLabel = `${server.name} (${serverKindLabel(server.kind)})`;
  // A single-model llama-server's /props describes that model; with several
  // models (router mode) it does not, so it only applies when one is listed.
  const runtime = listed.length === 1 ? props : undefined;
  return listed
    .filter((entry) => !allowed.size || allowed.has(entry.id))
    .map((entry) => {
      const numCtx = planServerContext({
        configured: server.contextLength,
        runtime: entry.runtimeContextLength ?? runtime?.contextLength,
        trained: entry.contextLength
      });
      return {
        source,
        sourceLabel,
        origin: safeOrigin(server.baseUrl),
        modelId: entry.id,
        version: 'local',
        toolSupport: resolveToolSupport({
          modelId: entry.id,
          allowlist: server.toolCallingModels,
          metadata: runtime?.toolCalling,
          visibilityMode: config.chatModelVisibility
        }),
        vision: runtime?.vision || entry.vision,
        window: planContextWindow({ modelContextLength: numCtx, configured: numCtx }),
        trainedContext: entry.contextLength
      };
    });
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
        source: 'ollama',
        sourceLabel: 'Ollama',
        origin: safeOrigin(baseUrl),
        modelId: entry.name,
        version: sanitizeVersion(entry.modified_at || entry.digest || 'local'),
        toolSupport: resolveToolSupport({
          modelId: entry.name,
          allowlist: config.ollama.toolCallingModels,
          metadata: metadata.toolCalling,
          visibilityMode: config.chatModelVisibility
        }),
        vision: metadata.vision,
        window: planContextWindow({ modelContextLength: metadata.contextLength, configured: config.ollama.contextLength }),
        trainedContext: metadata.contextLength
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
      source: 'lmstudio',
      sourceLabel: 'LM Studio',
      origin: safeOrigin(baseUrl),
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
      } else if (part instanceof vscode.LanguageModelDataPart && part.mimeType.startsWith('image/')) {
        parts.push({ kind: 'image', mimeType: part.mimeType, data: Buffer.from(part.data).toString('base64') });
      } else if (part instanceof vscode.LanguageModelDataPart && (part.mimeType.startsWith('text/') || part.mimeType.includes('json'))) {
        parts.push({ kind: 'text', text: new TextDecoder().decode(part.data) });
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

async function discoverForCommand(provider: LocalLlmChatProvider): Promise<{ discovered: DiscoveredModel[]; statuses: SourceStatus[] }> {
  provider.clearCache();
  const cancellation = new vscode.CancellationTokenSource();
  try {
    return await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'BBA LocalLLM Bridge: discovering models' },
      () => discoverModels(getConfig(), cancellation.token, true)
    );
  } finally {
    cancellation.dispose();
  }
}

function adviceFor(item: DiscoveredModel): string[] {
  const { warnings, notes } = recommendationsFor({
    modelId: item.modelId,
    numCtx: item.window.numCtx,
    trainedContext: item.trainedContext,
    toolCalling: item.toolSupport.supported,
    vision: item.vision
  });
  return [...warnings.map((warning) => `⚠ ${warning}`), ...notes];
}

function describeModel(item: DiscoveredModel): string {
  return [
    item.toolSupport.supported ? 'tools' : 'no tools',
    `context ${item.window.numCtx}`,
    item.vision ? 'vision' : undefined
  ]
    .filter(Boolean)
    .join(' · ');
}

async function inspectToolSupport(provider: LocalLlmChatProvider): Promise<void> {
  const { discovered: diagnostics } = await discoverForCommand(provider);

  if (!diagnostics.length) {
    await vscode.window.showWarningMessage(
      'BBA LocalLLM Bridge could not discover any models to inspect. Make sure Ollama, LM Studio or your custom server is running.'
    );
    return;
  }

  const picked = await vscode.window.showQuickPick(
    diagnostics.map((item) => ({
      label: `${item.sourceLabel}: ${item.modelId}`,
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
    [
      `${picked.item.modelId} (${picked.item.sourceLabel}) ${picked.item.toolSupport.supported ? 'supports' : 'does not advertise'} tool calling. ${picked.item.toolSupport.reason} Context window: ${picked.item.window.numCtx} tokens.`,
      ...adviceFor(picked.item)
    ].join(' ')
  );
}

type ModelPickItem = vscode.QuickPickItem & { key?: string };

/** One list of every model from every server: tick to show it in the chat model picker. */
async function manageModels(provider: LocalLlmChatProvider): Promise<void> {
  const { discovered, statuses } = await discoverForCommand(provider);
  const config = getConfig();
  const hidden = new Set(config.hiddenModels);
  const items: ModelPickItem[] = [];
  for (const status of statuses) {
    const state = status.error ? `unavailable: ${status.error}` : `${status.modelCount} model${status.modelCount === 1 ? '' : 's'}`;
    items.push({ label: `${status.label} · ${status.origin} · ${state}`, kind: vscode.QuickPickItemKind.Separator });
    for (const item of discovered.filter((entry) => entry.source === status.source)) {
      const key = modelKey(item);
      items.push({
        label: displayModelName(item.modelId),
        description: describeModel(item),
        detail: [item.toolSupport.reason, ...adviceFor(item)].join(' '),
        picked: !hidden.has(key),
        key
      });
    }
  }
  if (!discovered.length) {
    const problems = statuses.map((status) => `${status.label}: ${status.error ?? 'no models'}`).join(' | ');
    await vscode.window.showWarningMessage(`BBA LocalLLM Bridge found no models. ${problems || 'No server is enabled.'}`);
    return;
  }
  const picked = await vscode.window.showQuickPick(items, {
    canPickMany: true,
    title: 'BBA LocalLLM Bridge models',
    placeHolder: 'Ticked models appear in the chat model picker. Untick to hide.'
  });
  if (!picked) {
    return;
  }
  const next = nextHiddenModels({
    previous: config.hiddenModels,
    listed: discovered.map(modelKey),
    picked: picked.flatMap((item) => (item.key ? [item.key] : []))
  });
  await vscode.workspace.getConfiguration(CONFIG_SECTION).update('hiddenModels', next, vscode.ConfigurationTarget.Global);
  provider.clearCache();
  const shown = discovered.length - next.filter((key) => discovered.some((item) => modelKey(item) === key)).length;
  await vscode.window.showInformationMessage(`BBA LocalLLM Bridge: ${shown} of ${discovered.length} models shown in the model picker.`);
}

async function addServer(provider: LocalLlmChatProvider): Promise<void> {
  const type = await vscode.window.showQuickPick(
    [
      { label: 'llama.cpp', detail: 'llama-server (default http://127.0.0.1:8080). Reads context and tool support from /props.', value: 'llama.cpp', url: 'http://127.0.0.1:8080' },
      { label: 'OpenAI-compatible', detail: 'Any server with /v1/models and /v1/chat/completions: vLLM, LocalAI, Jan, KoboldCpp, text-generation-webui and others.', value: 'openai-compatible', url: 'http://127.0.0.1:8000' }
    ],
    { title: 'Add a model server', placeHolder: 'Server type' }
  );
  if (!type) {
    return;
  }
  const name = await vscode.window.showInputBox({
    title: 'Add a model server',
    prompt: 'A name for this server, shown in the model picker',
    value: type.value === 'llama.cpp' ? 'llama.cpp' : 'My server',
    validateInput: (value) => (profileIdFor(value) ? undefined : 'Use at least one letter or digit.')
  });
  if (!name) {
    return;
  }
  const raw = vscode.workspace.getConfiguration(CONFIG_SECTION).inspect<unknown>('servers')?.globalValue;
  const baseUrl = await vscode.window.showInputBox({
    title: 'Add a model server',
    prompt: 'Base URL of the server (with or without /v1)',
    value: type.url,
    validateInput: (value) => {
      try {
        addServerEntry(raw, { name, type: type.value, baseUrl: value });
        return undefined;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    }
  });
  if (!baseUrl) {
    return;
  }
  const next = addServerEntry(raw, { name, type: type.value, baseUrl });
  await vscode.workspace.getConfiguration(CONFIG_SECTION).update('servers', next, vscode.ConfigurationTarget.Global);
  provider.clearCache();
  const action = await vscode.window.showInformationMessage(
    `Added ${name}. Its models appear in the model picker once the server is running. If it needs an API key, set one now.`,
    'Set API Key'
  );
  if (action === 'Set API Key') {
    await setServerApiKey(provider, profileIdFor(name));
  }
}

async function pickServer(placeHolder: string): Promise<ServerProfile | undefined> {
  const { servers } = getConfig();
  if (!servers.length) {
    await vscode.window.showInformationMessage('No custom servers are configured. Use "BBA LocalLLM Bridge: Add Server" first.');
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    servers.map((server) => ({ label: server.name, description: `${serverKindLabel(server.kind)} · ${server.baseUrl}`, server })),
    { placeHolder }
  );
  return picked?.server;
}

async function removeServer(provider: LocalLlmChatProvider): Promise<void> {
  const server = await pickServer('Remove which server?');
  if (!server) {
    return;
  }
  const raw = vscode.workspace.getConfiguration(CONFIG_SECTION).inspect<unknown>('servers')?.globalValue;
  await vscode.workspace
    .getConfiguration(CONFIG_SECTION)
    .update('servers', removeServerEntry(raw, server.id), vscode.ConfigurationTarget.Global);
  await extensionContext?.secrets.delete(serverSecretKey(server));
  provider.clearCache();
  await vscode.window.showInformationMessage(`Removed ${server.name} and its stored API key.`);
}

async function setServerApiKey(provider: LocalLlmChatProvider, serverId?: string): Promise<void> {
  const server = serverId ? getConfig().servers.find((entry) => entry.id === serverId) : await pickServer('Set the API key for which server?');
  if (!server) {
    return;
  }
  const value = await vscode.window.showInputBox({
    title: `API key for ${server.name}`,
    prompt: 'Stored in VS Code secret storage, not in settings. Leave empty to remove it.',
    password: true,
    ignoreFocusOut: true
  });
  if (value === undefined) {
    return;
  }
  if (value) {
    await extensionContext?.secrets.store(serverSecretKey(server), value);
  } else {
    await extensionContext?.secrets.delete(serverSecretKey(server));
  }
  provider.clearCache();
  await vscode.window.showInformationMessage(value ? `API key for ${server.name} saved.` : `API key for ${server.name} removed.`);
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

