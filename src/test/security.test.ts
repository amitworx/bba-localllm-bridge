// Hardening checks from the 1.0.0 security audit (docs/SECURITY_AUDIT.md).
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { MAX_ERROR_BODY_CHARS, MAX_LINE_CHARS, fetchJson, runOpenAiChat } from '../backends/chat';

async function listen(handler: http.RequestListener): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

const sink = { text: () => undefined, toolCall: () => undefined };

test('A1: redirects are refused, so prompts never reach a server the user did not approve', async () => {
  let reached = 0;
  const target = await listen((_req, res) => {
    reached += 1;
    res.end('{}');
  });
  const redirector = await listen((_req, res) => {
    res.writeHead(307, { Location: `${target.url}/v1/chat/completions` });
    res.end();
  });
  try {
    await assert.rejects(
      runOpenAiChat(
        { baseUrl: redirector.url, modelId: 'm', messages: [{ role: 'user', parts: [{ kind: 'text', text: 'secret source' }] }], tools: [], toolMode: 'auto', timeoutMs: 5000, apiKey: 'k' },
        sink
      )
    );
    await assert.rejects(fetchJson(`${redirector.url}/v1/models`, { method: 'GET' }, 5000, undefined));
    assert.equal(reached, 0);
  } finally {
    await redirector.close();
    await target.close();
  }
});

test('A2: an error body is capped before it reaches the error message', async () => {
  const fetchImpl = (async () => new Response('x'.repeat(1_000_000), { status: 500, statusText: 'Server Error' })) as typeof fetch;
  await assert.rejects(fetchJson('http://local/x', { method: 'GET' }, 5000, undefined, fetchImpl), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.ok(error.message.length < MAX_ERROR_BODY_CHARS + 200, `message was ${error.message.length} chars`);
    return true;
  });
});

test('A3: a stream line without an end is cut off with an error instead of growing memory without limit', async () => {
  const chunk = new TextEncoder().encode('data: ' + 'y'.repeat(1024 * 1024));
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent * chunk.length > MAX_LINE_CHARS * 2) {
        controller.close();
        return;
      }
      sent += 1;
      controller.enqueue(chunk);
    }
  });
  const fetchImpl = (async () => new Response(body, { status: 200 })) as typeof fetch;
  await assert.rejects(
    runOpenAiChat({ baseUrl: 'http://local', modelId: 'm', messages: [], tools: [], toolMode: 'auto', timeoutMs: 5000 }, sink, fetchImpl),
    /too long/
  );
});

test('A4: settings that redirect data, hold secrets or remove tools are user-only and restricted in untrusted workspaces', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const manifest = require('../../package.json') as {
    contributes: { configuration: { properties: Record<string, { scope?: string }> } };
    capabilities: { untrustedWorkspaces: { restrictedConfigurations: string[] } };
  };
  const sensitive = [
    'bbaLocalLlmBridge.ollama.baseUrl',
    'bbaLocalLlmBridge.lmStudio.baseUrl',
    'bbaLocalLlmBridge.lmStudio.apiKey',
    'bbaLocalLlmBridge.servers',
    'bbaLocalLlmBridge.diagnosticToolFilter'
  ];
  for (const key of sensitive) {
    assert.equal(manifest.contributes.configuration.properties[key]?.scope, 'machine', key);
    assert.ok(manifest.capabilities.untrustedWorkspaces.restrictedConfigurations.includes(key), key);
  }
});
