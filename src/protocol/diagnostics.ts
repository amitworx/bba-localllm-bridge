// Privacy-preserving request diagnostics and the opt-in diagnostic tool filter.
// Diagnostics record counts, sizes and tool names only: never prompts, file
// contents, response text, argument values, endpoints or credentials.

import type { NeutralMessage } from './messages';
import { estimateRequestTokens } from './tokens';

interface NamedTool {
  name: string;
}

/**
 * Restrict the tools VS Code offered to an exact-name allowlist, for isolating
 * a single tool while debugging. Empty filter = unchanged. A filter that
 * matches none of the offered tools throws rather than silently dropping them.
 */
export function applyToolFilter<T extends NamedTool>(tools: readonly T[], filter: readonly string[]): readonly T[] {
  if (!filter.length || !tools.length) {
    return tools;
  }
  const wanted = new Set(filter);
  const kept = tools.filter((tool) => wanted.has(tool.name));
  if (!kept.length) {
    throw new Error(
      `bbaLocalLlmBridge.diagnosticToolFilter (${filter.join(', ')}) matched none of the ${tools.length} tools VS Code offered. ` +
        'Use exact tool names from Show Diagnostics, or clear the setting.'
    );
  }
  return kept;
}

export interface RequestDescription {
  provider: string;
  modelId: string;
  toolMode: string;
  messageCount: number;
  offeredToolCount: number;
  sentToolCount: number;
  sentToolNames: string[];
  messageBytes: number;
  toolSchemaBytes: number;
  /** Rough characters/4 estimate; excludes chat-template overhead. */
  estimatedInputTokens: number;
  contextTokens?: number;
  estimateExceedsContext: boolean;
}

export function describeRequest(options: {
  provider: string;
  modelId: string;
  messages: readonly NeutralMessage[];
  offeredToolCount: number;
  tools: readonly (NamedTool & { description?: string; inputSchema?: object })[];
  toolMode: string;
  numCtx?: number;
}): RequestDescription {
  const messageBytes = byteLength(JSON.stringify(options.messages));
  const toolSchemaBytes = options.tools.length ? byteLength(JSON.stringify(options.tools)) : 0;
  const estimatedInputTokens = estimateRequestTokens(options.messages, options.tools);
  return {
    provider: options.provider,
    modelId: options.modelId,
    toolMode: options.toolMode,
    messageCount: options.messages.length,
    offeredToolCount: options.offeredToolCount,
    sentToolCount: options.tools.length,
    sentToolNames: options.tools.map((tool) => tool.name),
    messageBytes,
    toolSchemaBytes,
    estimatedInputTokens,
    contextTokens: options.numCtx,
    estimateExceedsContext: options.numCtx ? estimatedInputTokens > options.numCtx : false
  };
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}
