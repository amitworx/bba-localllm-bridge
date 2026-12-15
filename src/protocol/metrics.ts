// Per-request performance and context-use summary for the status bar and the
// diagnostics log. Counts and timings only. No `vscode` imports: unit tested.

import type { ChatUsage } from '../backends/chat';

export interface RequestSummary {
  promptTokens: number;
  completionTokens: number;
  /** True when the token counts came from the server, false when estimated. */
  fromServer: boolean;
  timeToFirstOutputMs: number | undefined;
  totalMs: number;
  tokensPerSecond: number | undefined;
  contextTokens: number | undefined;
  contextUsedPercent: number | undefined;
}

export function summarizeRequest(options: {
  started: number;
  firstOutputAt: number | undefined;
  finished: number;
  usage: ChatUsage | undefined;
  estimatedPromptTokens: number;
  estimatedOutputTokens: number;
  contextTokens: number | undefined;
}): RequestSummary {
  const fromServer = options.usage?.promptTokens !== undefined;
  const promptTokens = options.usage?.promptTokens ?? options.estimatedPromptTokens;
  const completionTokens = options.usage?.completionTokens ?? options.estimatedOutputTokens;
  const streamingMs = options.firstOutputAt === undefined ? undefined : options.finished - options.firstOutputAt;
  const generationMs = options.usage?.generationMs ?? streamingMs;
  return {
    promptTokens,
    completionTokens,
    fromServer,
    timeToFirstOutputMs: options.firstOutputAt === undefined ? undefined : options.firstOutputAt - options.started,
    totalMs: options.finished - options.started,
    tokensPerSecond:
      completionTokens > 0 && generationMs && generationMs > 0 ? Math.round((completionTokens / generationMs) * 1000 * 10) / 10 : undefined,
    contextTokens: options.contextTokens,
    contextUsedPercent: options.contextTokens ? Math.round((promptTokens / options.contextTokens) * 100) : undefined
  };
}

export const CONTEXT_WARNING_PERCENT = 90;

function compact(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(value);
}

export function formatStatus(modelName: string, summary: RequestSummary): { text: string; tooltip: string; warning: boolean } {
  const approx = summary.fromServer ? '' : '~';
  const parts = [`$(dashboard) ${modelName}`];
  if (summary.contextTokens) {
    parts.push(`${approx}${compact(summary.promptTokens)}/${compact(summary.contextTokens)} ctx (${summary.contextUsedPercent}%)`);
  } else {
    parts.push(`${approx}${compact(summary.promptTokens)} ctx`);
  }
  if (summary.tokensPerSecond !== undefined) {
    parts.push(`${Math.round(summary.tokensPerSecond)} tok/s`);
  }
  const warning = (summary.contextUsedPercent ?? 0) >= CONTEXT_WARNING_PERCENT;
  const lines = [
    `Last request to ${modelName}`,
    summary.contextTokens
      ? `Prompt: ${summary.promptTokens} tokens, ${summary.contextUsedPercent}% of the context window (${summary.contextTokens})`
      : `Prompt: ${summary.promptTokens} tokens (context window unknown)`,
    `Reply: ${summary.completionTokens} tokens${summary.tokensPerSecond !== undefined ? ` at ${summary.tokensPerSecond} tokens/s` : ''}`,
    summary.timeToFirstOutputMs !== undefined ? `First output after ${(summary.timeToFirstOutputMs / 1000).toFixed(1)} s` : 'No output',
    `Total ${(summary.totalMs / 1000).toFixed(1)} s`,
    summary.fromServer ? 'Token counts are server-reported.' : 'Token counts are estimated; this server did not report them.',
    warning ? 'The context window is nearly full: start a new chat or load the model with a larger context.' : ''
  ];
  return { text: parts.join(' · '), tooltip: lines.filter(Boolean).join('\n'), warning };
}
