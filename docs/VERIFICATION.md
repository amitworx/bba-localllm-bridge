# Verification

## Automated

- `npm run check`: TypeScript compile, ESLint, and unit tests (Node's built-in runner, `src/test`). CI runs it on every push and pull request.
- `npm run e2e`: launches VS Code with the extension, selects a model through `vscode.lm`, and runs a multi-step tool loop in a temporary workspace (read a buggy `math.js`, write the fix, run `node test.js`). It fails unless the test prints PASS. Set `E2E_MODEL` (for example `ollama::qwen3-coder:30b` or `lmstudio::qwen3-8b`) and `VSCODE_EXECUTABLE` to use an installed VS Code.

## Live results (2026-12-09 and 2026-12-10)

Machine: Windows 11, CPU-only inference, VS Code 1.149, Ollama 0.40.19, LM Studio with `lms` CLI.

| Provider | Model | Context | e2e result |
| --- | --- | --- | --- |
| Ollama | qwen2.5:3b | 16384 | PASS: read, write and run in 3 steps |
| Ollama | qwen3-coder:30b | 16384 | PASS: 5 tool calls, about 2 minutes on CPU |
| LM Studio | qwen3-8b (trained for tool use) | loaded 40960 max | PASS: 3 native tool calls |
| LM Studio | qwen2.5-coder-7b-instruct (not trained) | 32768 | PASS, but its text tool-call format varies between turns and it sometimes skips a step |

Not yet verified live: Copilot Agent mode in the Chat panel with its full built-in tool set (dozens of tools), and image input.

## Root causes found (reproduced against Ollama 0.40.19)

1. OpenAI-compatible history sent tool-call `arguments` as an object and tool results without `tool_call_id`. The server returned `400 cannot unmarshal object into ... arguments of type string` on the turn after a tool call. Fixed in 0.1.0.
2. That 400 triggered a silent retry without tools, so Agent mode degraded into plain chat. Removed in 0.1.0; a clear error is raised instead.
3. Ollama ran with its 4096-token default context. A 16k-token agent-style prompt was cut to 2,050 evaluated tokens and lost the system prompt. With `num_ctx` 32768 the same prompt was answered correctly. Fixed in 0.1.0.
4. Tool support was read from Ollama model families, which never contain it. Now read from `/api/show` capabilities.

## Earlier field evidence (October 2026, from PR #1)

Diagnostics from real Copilot Agent requests on qwen3:8b with a 4096-token context: a 34-tool request serialized to about 15 KB of messages plus 59 KB of tool schemas (about 18,700 estimated tokens), while Ollama reported only 2,050 prompt tokens evaluated. The model then answered as text or produced incomplete calls (missing `filePath`, invalid IDs). With a single `read_file` tool the loop worked. This matches root cause 3: Agent mode needs a context well above 16k tokens.

## Diagnostics

Run `BBA LocalLLM Bridge: Show Diagnostics`. Each request logs one JSON line with request ID, provider, model, tool mode, message count, offered and sent tool counts and names, serialized message and schema bytes, a rough characters/4 token estimate and the context size; completion logs duration, text length and tool-call names; errors log type, HTTP status and cancellation. Prompts, file contents, response text, argument values, endpoints and credentials are never logged.

To isolate one tool, set `bbaLocalLlmBridge.diagnosticToolFilter` to `["read_file"]`. A filter that matches none of the offered tools fails the request rather than silently removing tools. Clear it after testing.

## Release pipeline (December 2026, OIDC Trusted Publishing branch)

Verified locally on Windows, Node 24.21, `@vscode/vsce` 4.1.1. Nothing was tagged, published or released.

- `npm run check`: compile, lint and all unit tests pass, including `src/test/release.test.ts` (tag, version, changelog, VSIX allowlist and Marketplace-state rules).
- `actionlint` 1.7.12 (release binary, checksum verified): no findings for `check.yml` and `publish.yml`. Shellcheck was not available, so the `run:` scripts were not shellchecked.
- The verify job's steps were run by hand in a clean copy, with a separate temp directory standing in for `RUNNER_TEMP`: `npm ci`, `npm run check`, `prepare --ref refs/tags/v0.1.2`, `vsce package`, `check-vsix` (21 entries, passes) and `published-state` (0.1.2 not published; 0.1.0 published). A tag/version mismatch (`v0.1.3`) failed as expected.
- An earlier dry run wrote scratch files inside the workspace; they were packaged into the VSIX, and the first denylist version of the check missed them. The check is now an allowlist, with a regression test.
- The `main`-ancestry check was simulated in a throwaway repository: an annotated tag on `main` was accepted, and a tag on a side branch was rejected.
- Publish job install: `npm ci --ignore-scripts` in a clean copy still provides a working `vsce` 4.1.1 with `--oidc` and `--packagePath`.
- `vsce` source (4.1.1): with `--oidc`, the PAT is forced to undefined, combining `--oidc` with `--pat` or `--azure-credential` throws, and the token comes only from `ACTIONS_ID_TOKEN_REQUEST_URL`/`_TOKEN` (audience `marketplace.visualstudio.com`).
- Not verified: an actual GitHub Actions run, the OIDC token exchange, the `marketplace` environment approval, `gh release` behaviour, and the value of `GITHUB_SHA` for annotated tags. The workflow peels both refs to commits, so either value works.

## Release pipeline, QA remediation 1 (2026-12-10)

Verified locally on Windows, Node 24.21, `@vscode/vsce` 4.1.1. Nothing was tagged, published or released.

- Marketplace behaviour, checked live:
  - The `vspackage` download of 0.0.3 and 0.1.0 is byte-identical to the VSIX files that were uploaded (same SHA-256). This is the basis for attaching the Marketplace copy to GitHub releases.
  - The gallery query (`extensionquery`, filterType 7, flags 1) returns `TotalCount` 1 with the versions for this extension, and `TotalCount` 0 with no extensions for an unknown one.
  - `vspackage` returns 404 `ExtensionAssetNotFoundException` for the unpublished 0.1.2, for an unknown extension and for an unknown publisher.
  - `vsce show --json` prints a bare `undefined` for an unknown extension and is no longer used.
- `node out/release/cli.js published-state`: live `not-published` for 0.1.2, and `published` for 0.1.0 (run with a copy of `package.json` set to 0.1.0).
- `fetch-published` for 0.1.0 downloaded a file with the uploaded file's SHA-256.
- `plan-release` with real files:
  - Original artifact, no release: create.
  - Different artifact on a full re-run: create from the Marketplace copy, with a notice.
  - Different artifact when this run published: fail.
  - Marketplace copy missing: fail.
  - Existing release with only the VSIX: upload the checksum only.
  - Existing release with a bad checksum: fail.
- `check-source`: `origin/main` (9d949b7) accepted on the first-parent history of `main`. The unmerged branch head e38826d was rejected.
- `npm run check`: all unit tests pass. New tests cover:
  - Publication state (`publication.test.ts`).
  - Release recovery scenarios (`releasePlan.test.ts`).
  - The source policy (`releaseSource.test.ts`).
  - Static workflow security (`workflows.test.ts`).
- `actionlint` 1.7.12 with ShellCheck 0.11.0 on PATH: no findings in either workflow.
- ShellCheck 0.11.0 (`shellcheck-py` wheel), `-S style`: no findings on all 20 scripts extracted with `cli.js extract-scripts` (18 from `publish.yml`, 2 from `check.yml`). No exclusions. A deliberately bad script still reports SC2086, so ShellCheck was active.
- A VSIX packaging dry run in a clean copy: 21 entries; the allowlist check passes; no `node_modules`, `out/release` or `out/test` entries.
- Not verified: a real GitHub Actions run, the OIDC exchange, the environment approval, and the `gh` release commands against a real release.

## 0.2.0 provider expansion (2026-12-14)

Machine: Windows 11, NVIDIA RTX A2000 6 GB, LM Studio server with qwen3.5-9b loaded at 32k context. Ollama had no models on this machine.

- `npm run check`: all unit tests pass, including 11 new ones in `servers.test.ts` (profile validation, model id round-trip, `/v1/models` and llama.cpp `/props` parsing, context planning, visibility and Add/Remove Server edits).
- `npm run e2e` through a **generic OpenAI-compatible** server entry pointed at LM Studio's `http://127.0.0.1:1234/v1` (`E2E_MODEL=server:generic::qwen3.5-9b`): pass. The model read both files, fixed `math.js`, ran `node test.js` and got PASS in 4 tool calls. The hostile workspace also set a `servers` entry pointing at 203.0.113.10; it was ignored.
- `npm run e2e` on the built-in LM Studio provider (`lmstudio::qwen3.5-9b`): pass in 4 tool calls (regression check).
- **llama.cpp**, `llama-server` build 13171 (winget `ggml.llamacpp`, Vulkan), Qwen3.5-9B Q4_K_M, `-c 32768 --jinja`:
  - The real `/props` has `default_generation_settings.n_ctx` 32768, `modalities.vision` false and `chat_template_caps.supports_tool_calls` true, as parsed. `/v1/models` also reports `meta.n_ctx` (32768) and `meta.n_ctx_train` (262144); `meta.n_ctx` is now used per model.
  - `npm run e2e` with `E2E_MODEL=server:llama::<gguf path>`: pass, twice (read, fix, run; 4 tool calls). The model reported 28672 input tokens (32768 minus the 4096 output reserve).
  - llama-server names models by file path, so the picker now shows the file name (`Qwen3.5-9B-Q4_K_M`).
- Not verified: the Add Server, Manage Models and Set Server API Key dialogs, which need clicking through VS Code UI; llama.cpp router mode with several models.

## 0.3.0 intelligence and usability (2026-12-15)

Same machine. LM Studio with qwen3.5-9b at 32k; llama-server build 13171 with Qwen3.5-9B Q4_K_M.

- Token estimates were checked against the real Qwen3.5 tokenizer (llama-server `/tokenize`). Measured counts are in `tokens.test.ts`; the estimate lands within -10% to +35% of each short sample. Characters/4 undercounted the Chinese and Hindi samples by about 1.7x and a line of numbers by 3.6x. On whole files the new estimate is within 6% (README 3082 vs 3095 real, extension.ts 10635 vs 10776, package.json 3147 vs 3352), where characters/4 was 2% to 10% under.
- Server-reported usage, called through the built backend:
  - LM Studio with `stream_options.include_usage`: prompt and completion tokens reported; without it, nothing.
  - llama.cpp: tokens and prompt/generation times reported from `timings` with or without `include_usage`.
  - Ollama: not run live (no models on this machine); parsed from `prompt_eval_count`, `eval_count` and durations per its API, covered by unit tests.
- Image input, new `E2E_TASK=vision` e2e (sends a 64x64 solid red PNG through `vscode.lm` and checks the reply names the colour):
  - llama.cpp started with `--mmproj mmproj-Qwen3.5-9B-BF16.gguf`: `/v1/models` lists `input_modalities` `["text","image","video"]`; reply "Red": pass.
  - LM Studio qwen3.5-9b: reply "Red": pass.
- Agent loop regression (`npm run e2e`): llama.cpp (with mmproj) pass in 4 tool calls; LM Studio pass in 4 tool calls.
- `npm run check`: all unit tests pass.
- Not verified live: the status bar text and the recommendations in tooltips and Manage Models (VS Code UI; covered by unit tests of the text they show); Ollama usage and images.

## 1.0.0 stable release (2026-12-15)

Machine: Windows 11 Pro, RTX A2000 6 GB, VS Code 1.150.0, LM Studio 0.4.31, llama-server build 13171. Model: Qwen3.5-9B (Q4_K_M) at 32k context.

- `npm run check`: all unit tests pass, including new suites for the provider adapters (`providers.test.ts`), the security fixes (`security.test.ts`: a real local redirect is refused and the target never receives the request; capped error bodies and stream lines; sensitive settings are `machine` scoped and restricted), and a full agent loop through each adapter against the fake servers (`fakeServer.test.ts`).
- `npm run e2e:fake` (real VS Code, scripted fake servers, no model): agent loop on Ollama, LM Studio, OpenAI-compatible (tool calls written as text) and llama.cpp; images on Ollama and llama.cpp; VS Code's 42 built-in tools offered on LM Studio. All pass with no protocol violations, locally and in GitHub Actions on `ubuntu-latest`, `windows-latest` and `macos-latest` (VS Code 1.150.0), and on Ubuntu with VS Code 1.105.0, the oldest supported.
- Live after the provider refactor, `npm run e2e`:
  - LM Studio qwen3.5-9b: agent loop pass (4 tool calls); `E2E_TASK=vision` pass ("Red").
  - llama.cpp with `--mmproj`: agent loop pass (4 tool calls); vision pass ("Red").
- Live with VS Code's full built-in tool set, `E2E_TASK=fulltools`: 42 tools, 50,851 bytes of real tool definitions, offered next to the three task tools.
  - llama.cpp (`--jinja`, 32k): pass in 4 tool calls, none to other tools. llama.cpp accepted every schema.
  - LM Studio: pass in 4 tool calls, none to other tools.
- The VSIX (31 files) passes `check-vsix`.
- Ollama 0.40.22, models pulled for 1.0.0:
  - qwen2.5:3b (16384 context): agent loop pass in 3 tool calls. A direct request through the Ollama adapter reported prompt and reply tokens and both durations (`prompt_eval_count`, `eval_count`, `*_duration`).
  - qwen3.5:9b (32768 context; `/api/show` capabilities completion, vision, tools, thinking): agent loop pass (4 tool calls), `fulltools` with 42 tools pass (4 tool calls, none to other tools), vision pass ("Red").
- More LM Studio models already on disk, 32768 context:
  - gemma-4-e4b-it: agent loop pass (3 tool calls), vision pass.
  - ministral-3-3b-instruct-2512: agent loop pass (3 tool calls), vision pass.
  - glm-4.6v-flash: vision pass, agent loop **fail**. After the first tool result it streams the same `read_file` call over and over. Sending the same history straight to LM Studio's `/v1/chat/completions` (no extension involved, `max_tokens` 1500) reproduced it: about 500 tool-call deltas repeating `{"path":"math.js"}` until `finish_reason: length`. A model or chat-template problem, not the bridge.
- Not verified: Agent mode typed into the Chat panel by hand (the e2e drives the same provider through `vscode.lm` with the same tools, but not the Chat UI); remote setups (SSH, WSL, containers).
