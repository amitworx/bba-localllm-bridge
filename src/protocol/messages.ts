// Pure conversion from a provider-neutral chat transcript to the wire formats
// used by LM Studio (OpenAI-compatible) and Ollama (/api/chat).
// Kept free of `vscode` imports so it can be unit tested with node:test.

export type NeutralPart =
  | { kind: 'text'; text: string }
  | { kind: 'toolCall'; callId: string; name: string; input: object }
  | { kind: 'toolResult'; callId: string; content: string }
  /** An image attached to a message; `data` is base64. */
  | { kind: 'image'; mimeType: string; data: string };

export interface NeutralMessage {
  role: 'system' | 'user' | 'assistant';
  parts: NeutralPart[];
}

export interface OpenAiToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export type OpenAiContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface OpenAiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null | OpenAiContentPart[];
  tool_calls?: OpenAiToolCall[];
  tool_call_id?: string;
}

export interface OllamaToolCall {
  id?: string;
  type: 'function';
  function: { name: string; arguments: object };
}

export interface OllamaMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_calls?: OllamaToolCall[];
  tool_name?: string;
  tool_call_id?: string;
  images?: string[];
}

interface SplitMessage {
  text: string;
  images: Extract<NeutralPart, { kind: 'image' }>[];
  toolCalls: Extract<NeutralPart, { kind: 'toolCall' }>[];
  toolResults: Extract<NeutralPart, { kind: 'toolResult' }>[];
}

function split(message: NeutralMessage): SplitMessage {
  const result: SplitMessage = { text: '', images: [], toolCalls: [], toolResults: [] };
  for (const part of message.parts) {
    if (part.kind === 'text') {
      result.text += part.text;
    } else if (part.kind === 'image') {
      result.images.push(part);
    } else if (part.kind === 'toolCall') {
      result.toolCalls.push(part);
    } else {
      result.toolResults.push(part);
    }
  }
  return result;
}

export function toOpenAiMessages(messages: readonly NeutralMessage[]): OpenAiMessage[] {
  const out: OpenAiMessage[] = [];
  for (const message of messages) {
    const { text, images, toolCalls, toolResults } = split(message);

    for (const result of toolResults) {
      out.push({ role: 'tool', tool_call_id: result.callId, content: result.content });
    }

    if (images.length && message.role !== 'assistant') {
      out.push({
        role: message.role,
        content: [
          ...(text ? [{ type: 'text' as const, text }] : []),
          ...images.map((image) => ({ type: 'image_url' as const, image_url: { url: `data:${image.mimeType};base64,${image.data}` } }))
        ]
      });
      continue;
    }

    if (message.role === 'assistant' && toolCalls.length) {
      out.push({
        role: 'assistant',
        content: text || null,
        tool_calls: toolCalls.map((call) => ({
          id: call.callId,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.input ?? {}) }
        }))
      });
      continue;
    }

    if (text || !toolResults.length) {
      out.push({ role: message.role, content: text });
    }
  }
  return out;
}

export function toOllamaMessages(messages: readonly NeutralMessage[]): OllamaMessage[] {
  const out: OllamaMessage[] = [];
  const toolNames = new Map<string, string>();

  for (const message of messages) {
    const { text, images, toolCalls, toolResults } = split(message);

    for (const result of toolResults) {
      out.push({
        role: 'tool',
        tool_name: toolNames.get(result.callId) ?? 'tool',
        tool_call_id: result.callId,
        content: result.content
      });
    }

    if (message.role === 'assistant' && toolCalls.length) {
      for (const call of toolCalls) {
        toolNames.set(call.callId, call.name);
      }
      out.push({
        role: 'assistant',
        content: text,
        tool_calls: toolCalls.map((call) => ({
          id: call.callId,
          type: 'function',
          function: { name: call.name, arguments: call.input ?? {} }
        }))
      });
      continue;
    }

    if (images.length) {
      out.push({ role: message.role, content: text, images: images.map((image) => image.data) });
      continue;
    }

    if (text || !toolResults.length) {
      out.push({ role: message.role, content: text });
    }
  }
  return out;
}
