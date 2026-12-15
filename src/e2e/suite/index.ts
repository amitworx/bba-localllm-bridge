import { execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import * as vscode from 'vscode';

const MAX_STEPS = 10;

const TOOLS: vscode.LanguageModelChatTool[] = [
  {
    name: 'read_file',
    description: 'Read a text file from the workspace. Returns its full contents.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Path relative to the workspace root' } },
      required: ['path']
    }
  },
  {
    name: 'write_file',
    description: 'Overwrite a workspace file with new full contents.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the workspace root' },
        content: { type: 'string', description: 'The complete new file contents' }
      },
      required: ['path', 'content']
    }
  },
  {
    name: 'run_in_terminal',
    description: 'Run a shell command in the workspace root and return its output and exit code.',
    inputSchema: {
      type: 'object',
      properties: { command: { type: 'string' } },
      required: ['command']
    }
  }
];

export async function run(): Promise<void> {
  const workspace = process.env.E2E_WORKSPACE as string;
  const modelId = process.env.E2E_MODEL as string;
  const log: string[] = [];
  const write = () => fs.writeFileSync(path.join(workspace, 'e2e-transcript.txt'), log.join('\n'));

  if (process.env.E2E_TASK === 'vision') {
    return runVision(workspace, modelId, log, write);
  }

  try {
    await vscode.extensions.getExtension('amitworx.bba-localllm-bridge')?.activate();
    const models = await vscode.lm.selectChatModels({ vendor: 'bba-local-llm-bridge' });
    log.push(`Models: ${models.map((m) => `${m.id} (in ${m.maxInputTokens})`).join(', ')}`);
    const model = models.find((m) => m.id === modelId);
    if (!model) {
      throw new Error(`Model ${modelId} not found`);
    }

    // E2E_TASK=fulltools also offers every tool VS Code itself registers (dozens,
    // with real schemas), as Agent mode does. Only the three task tools run here;
    // any other call is answered with an error result and counted.
    const ours = new Set(TOOLS.map((tool) => tool.name));
    if (process.env.E2E_TASK === 'fulltools') {
      await toolsSettled();
    }
    const extra: vscode.LanguageModelChatTool[] =
      process.env.E2E_TASK === 'fulltools'
        ? vscode.lm.tools
            .filter((tool) => !ours.has(tool.name))
            .map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }))
        : [];
    const offered = [...TOOLS, ...extra];
    log.push(`Tools offered: ${offered.length} (${JSON.stringify(offered).length} bytes of definitions)`);
    let otherCalls = 0;

    const messages: vscode.LanguageModelChatMessage[] = [
      vscode.LanguageModelChatMessage.User(
        'You are a coding agent working in a workspace. Use the tools; do not just describe changes.\n' +
          'Task: test.js is failing. Read math.js, fix the bug, write the fixed file, then run `node test.js` ' +
          'to confirm it prints PASS. When it passes, reply with a one-line summary.'
      )
    ];

    let toolCallsMade = 0;
    for (let step = 1; step <= MAX_STEPS; step += 1) {
      const response = await model.sendRequest(messages, { tools: offered }, new vscode.CancellationTokenSource().token);
      const assistantParts: Array<vscode.LanguageModelTextPart | vscode.LanguageModelToolCallPart> = [];
      const calls: vscode.LanguageModelToolCallPart[] = [];
      let text = '';
      for await (const part of response.stream) {
        if (part instanceof vscode.LanguageModelTextPart) {
          text += part.value;
        } else if (part instanceof vscode.LanguageModelToolCallPart) {
          calls.push(part);
        }
      }
      if (text) {
        assistantParts.push(new vscode.LanguageModelTextPart(text));
      }
      assistantParts.push(...calls);
      log.push(`\n[step ${step}] text: ${JSON.stringify(text.slice(0, 300))}`);
      write();

      if (!calls.length) {
        break;
      }
      messages.push(vscode.LanguageModelChatMessage.Assistant(assistantParts));
      const results: vscode.LanguageModelToolResultPart[] = [];
      for (const call of calls) {
        toolCallsMade += 1;
        if (!ours.has(call.name)) {
          otherCalls += 1;
        }
        const output = ours.has(call.name)
          ? executeTool(workspace, call.name, call.input as Record<string, unknown>)
          : `Error: ${call.name} is not available in this test. Use read_file, write_file or run_in_terminal.`;
        log.push(`[step ${step}] call ${call.name} ${JSON.stringify(call.input).slice(0, 300)}\n  -> ${output.slice(0, 200)}`);
        results.push(new vscode.LanguageModelToolResultPart(call.callId, [new vscode.LanguageModelTextPart(output)]));
      }
      messages.push(vscode.LanguageModelChatMessage.User(results));
      write();
    }

    const final = runCommand(workspace, 'node test.js');
    log.push(`\nTool calls made: ${toolCallsMade} (${otherCalls} to other tools)`);
    log.push(`Final check (node test.js): ${final}`);
    write();
    if (!final.includes('PASS')) {
      throw new Error('test.js still fails after the agent loop');
    }
  } catch (error) {
    log.push(`ERROR: ${error instanceof Error ? error.stack || error.message : String(error)}`);
    write();
    throw error;
  }
}

function executeTool(workspace: string, name: string, input: Record<string, unknown>): string {
  try {
    const target = typeof input.path === 'string' ? path.resolve(workspace, input.path) : '';
    if (target && !target.startsWith(workspace)) {
      return 'Error: path is outside the workspace';
    }
    switch (name) {
      case 'read_file':
        return fs.readFileSync(target, 'utf8');
      case 'write_file':
        fs.writeFileSync(target, String(input.content ?? ''));
        return `Wrote ${input.path}`;
      case 'run_in_terminal':
        return runCommand(workspace, String(input.command ?? ''));
      default:
        return `Error: unknown tool ${name}`;
    }
  } catch (error) {
    return `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function runCommand(workspace: string, command: string): string {
  try {
    return `exit 0\n${execSync(command, { cwd: workspace, encoding: 'utf8', timeout: 60000, stdio: 'pipe' })}`;
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return `exit ${failure.status ?? 1}\n${failure.stdout ?? ''}${failure.stderr ?? ''}`;
  }
}

/** Sends a solid red PNG and checks the model names the colour (image input end to end). */
async function runVision(workspace: string, modelId: string, log: string[], write: () => void): Promise<void> {
  try {
    await vscode.extensions.getExtension('amitworx.bba-localllm-bridge')?.activate();
    const models = await vscode.lm.selectChatModels({ vendor: 'bba-local-llm-bridge' });
    const model = models.find((m) => m.id === modelId);
    if (!model) {
      throw new Error(`Model ${modelId} not found`);
    }
    const message = vscode.LanguageModelChatMessage.User([
      new vscode.LanguageModelTextPart('What colour fills this image? Answer with one word.'),
      vscode.LanguageModelDataPart.image(solidPng(64, 64, [220, 20, 20]), 'image/png')
    ]);
    const response = await model.sendRequest([message], {}, new vscode.CancellationTokenSource().token);
    let text = '';
    for await (const part of response.stream) {
      if (part instanceof vscode.LanguageModelTextPart) {
        text += part.value;
      }
    }
    log.push(`Vision reply: ${JSON.stringify(text.slice(-200))}`);
    write();
    if (!/red/i.test(text)) {
      throw new Error('The model did not say the image is red');
    }
    log.push('Final check (vision): PASS');
    write();
  } catch (error) {
    log.push(`ERROR: ${error instanceof Error ? error.stack || error.message : String(error)}`);
    write();
    throw error;
  }
}

function solidPng(width: number, height: number, [r, g, b]: [number, number, number]): Uint8Array {
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x += 1) {
    row.set([r, g, b], 1 + x * 3);
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

/** Built-in extensions register their tools as they activate: wait until the count stops changing. */
async function toolsSettled(): Promise<void> {
  let last = -1;
  let stable = 0;
  for (let waited = 0; waited < 30_000 && stable < 3; waited += 1000) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    stable = vscode.lm.tools.length === last ? stable + 1 : 0;
    last = vscode.lm.tools.length;
  }
}
