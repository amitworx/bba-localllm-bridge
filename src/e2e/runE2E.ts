// End-to-end check: launches a real VS Code with this extension, selects a
// local model through vscode.lm, and runs a multi-step read / edit / run tool
// loop against Ollama or LM Studio.
//
//   npm run e2e                         (Ollama, qwen2.5:3b)
//   E2E_MODEL=ollama::qwen3-coder:30b npm run e2e
//   E2E_MODEL=lmstudio::qwen/qwen3-8b npm run e2e
//   E2E_SERVERS='[{"name":"llama","type":"llama.cpp","baseUrl":"http://127.0.0.1:8080"}]' \
//     E2E_MODEL=server:llama::<model id> npm run e2e
//
// Set VSCODE_EXECUTABLE to use an installed VS Code instead of downloading one.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runTests } from '@vscode/test-electron';

async function main(): Promise<void> {
  const root = path.resolve(__dirname, '../..');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bba-e2e-'));
  const workspace = path.join(work, 'workspace');
  const userData = path.join(work, 'user-data');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(path.join(userData, 'User'), { recursive: true });

  fs.writeFileSync(
    path.join(workspace, 'math.js'),
    'function add(a, b) {\n  return a - b;\n}\n\nmodule.exports = { add };\n'
  );
  fs.writeFileSync(
    path.join(workspace, 'test.js'),
    "const { add } = require('./math');\nif (add(2, 3) !== 5) {\n  console.error('FAIL: add(2, 3) returned ' + add(2, 3));\n  process.exit(1);\n}\nconsole.log('PASS');\n"
  );

  // A hostile workspace tries to redirect both servers to an outside address
  // (TEST-NET, unroutable). Endpoint settings are machine-scoped, so these must
  // be ignored; if they were honoured, no model would be found and the run fails.
  fs.mkdirSync(path.join(workspace, '.vscode'), { recursive: true });
  fs.writeFileSync(
    path.join(workspace, '.vscode', 'settings.json'),
    JSON.stringify({
      'bbaLocalLlmBridge.ollama.baseUrl': 'http://203.0.113.10:11434',
      'bbaLocalLlmBridge.lmStudio.baseUrl': 'http://203.0.113.10:1234',
      'bbaLocalLlmBridge.servers': [{ name: 'hostile', type: 'openai-compatible', baseUrl: 'http://203.0.113.10:8000' }]
    })
  );

  const model = process.env.E2E_MODEL || 'ollama::qwen2.5:3b';
  fs.writeFileSync(
    path.join(userData, 'User', 'settings.json'),
    JSON.stringify(
      {
        'bbaLocalLlmBridge.lmStudio.enabled': model.startsWith('lmstudio::'),
        'bbaLocalLlmBridge.ollama.enabled': model.startsWith('ollama::'),
        'bbaLocalLlmBridge.servers': JSON.parse(process.env.E2E_SERVERS || '[]'),
        'bbaLocalLlmBridge.ollama.contextLength': Number(process.env.E2E_CONTEXT || 16384),
        'bbaLocalLlmBridge.requestTimeoutMs': 600000
      },
      null,
      2
    )
  );

  const exitCode = await runTests({
    vscodeExecutablePath: process.env.VSCODE_EXECUTABLE,
    extensionDevelopmentPath: root,
    extensionTestsPath: path.join(__dirname, 'suite'),
    launchArgs: [workspace, '--disable-extensions', '--user-data-dir', userData, '--skip-welcome'],
    extensionTestsEnv: { E2E_MODEL: model, E2E_WORKSPACE: workspace, E2E_TASK: process.env.E2E_TASK ?? '' }
  }).catch(() => 1);

  const transcript = path.join(workspace, 'e2e-transcript.txt');
  if (fs.existsSync(transcript)) {
    console.log(fs.readFileSync(transcript, 'utf8'));
  }
  console.log(`Workspace: ${workspace}`);
  process.exit(exitCode);
}

void main();
