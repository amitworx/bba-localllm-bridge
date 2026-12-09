import { execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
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

  try {
    await vscode.extensions.getExtension('amitworx.bba-localllm-bridge')?.activate();
    const models = await vscode.lm.selectChatModels({ vendor: 'bba-local-llm-bridge' });
    log.push(`Models: ${models.map((m) => `${m.id} (in ${m.maxInputTokens})`).join(', ')}`);
    const model = models.find((m) => m.id === modelId);
    if (!model) {
      throw new Error(`Model ${modelId} not found`);
    }

    const messages: vscode.LanguageModelChatMessage[] = [
      vscode.LanguageModelChatMessage.User(
        'You are a coding agent working in a workspace. Use the tools; do not just describe changes.\n' +
          'Task: test.js is failing. Read math.js, fix the bug, write the fixed file, then run `node test.js` ' +
          'to confirm it prints PASS. When it passes, reply with a one-line summary.'
      )
    ];

    let toolCallsMade = 0;
    for (let step = 1; step <= MAX_STEPS; step += 1) {
      const response = await model.sendRequest(messages, { tools: TOOLS }, new vscode.CancellationTokenSource().token);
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
        const output = executeTool(workspace, call.name, call.input as Record<string, unknown>);
        log.push(`[step ${step}] call ${call.name} ${JSON.stringify(call.input).slice(0, 300)}\n  -> ${output.slice(0, 200)}`);
        results.push(new vscode.LanguageModelToolResultPart(call.callId, [new vscode.LanguageModelTextPart(output)]));
      }
      messages.push(vscode.LanguageModelChatMessage.User(results));
      write();
    }

    const final = runCommand(workspace, 'node test.js');
    log.push(`\nTool calls made: ${toolCallsMade}`);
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
