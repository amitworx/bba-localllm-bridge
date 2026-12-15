# BBA LocalLLM Bridge

Use local models from Ollama, LM Studio, llama.cpp or any OpenAI-compatible server in VS Code chat and Agent mode.

## What this extension does

This extension registers a `LanguageModelChatProvider` named **BBA LocalLLM Bridge**. When VS Code asks the provider for available models, it:

- discovers models from `Ollama` via `/api/tags`
- discovers models from `LM Studio` via `/v1/models`
- discovers models from any servers you add: `llama.cpp` (`llama-server`) or another OpenAI-compatible server, via `/v1/models`
- publishes those models into the chat model picker
- forwards chat requests to the selected local model with streaming responses

## Current scope

It currently:

- streams chat responses, including when tools are enabled
- supports tool calling for VS Code Agent mode (read files, edit files, run commands, multi-step tool loops)
- reads tool support and context length from Ollama (`/api/show`) and LM Studio (`/api/v1/models`)
- sends a proper context window (`num_ctx`) to Ollama so large agent prompts are not truncated
- converts tool calls that a model writes as text (`<tool_call>` JSON, Qwen3-Coder XML, Mistral `[TOOL_CALLS]`, bare JSON) into real tool calls
- lets you choose which models appear, across every server, with `Manage Models`
- uses naive token counting for VS Code budgeting

It does not yet:

- support images
- estimate tokens with model-specific tokenizers
- expose embeddings, completions, or rerank endpoints

## Extension settings

Open Settings and search for `BBA LocalLLM Bridge`.

Important settings:

- `bbaLocalLlmBridge.chatModelVisibility`
- `bbaLocalLlmBridge.ollama.baseUrl`
- `bbaLocalLlmBridge.ollama.contextLength` (default 32768)
- `bbaLocalLlmBridge.ollama.models`
- `bbaLocalLlmBridge.ollama.toolCallingModels`
- `bbaLocalLlmBridge.lmStudio.baseUrl`
- `bbaLocalLlmBridge.lmStudio.models`
- `bbaLocalLlmBridge.lmStudio.toolCallingModels`
- `bbaLocalLlmBridge.servers` (llama.cpp and other OpenAI-compatible servers)
- `bbaLocalLlmBridge.hiddenModels` (edited by `Manage Models`)

## Quick Start

### For most users

1. Start Ollama or the LM Studio local server.
2. Open VS Code.
3. Open the Command Palette.
4. Run `BBA LocalLLM Bridge: Configure Chat Visibility`.
5. Choose `Balanced (Recommended)`.
6. Run `BBA LocalLLM Bridge: Refresh Models`.
7. Open Chat and pick a model from **BBA LocalLLM Bridge**.

`Balanced` is the recommended mode for most users: it uses the tool support each server reports, and only guesses when the server reports nothing.

## If Models Appear In Model Manager But Not In Chat

This usually means VS Code is filtering models based on the current chat mode or tool requirements.

Try this:

1. Run `BBA LocalLLM Bridge: Configure Chat Visibility`.
2. Choose `Balanced (Recommended)`.
3. Run `BBA LocalLLM Bridge: Refresh Models`.
4. Re-open the Chat model picker.
5. If needed, reload VS Code.

If you still want the most permissive behavior, choose `All Chat Models`.

## Tool Calling

VS Code Agent mode runs the tool loop; this extension translates each request and response for Ollama or LM Studio. A model shows up for Agent mode when it advertises tool calling:

- Ollama: from the `tools` capability in `/api/show` (most current Qwen, Llama 3.x, Gemma, Mistral models have it)
- LM Studio: from `trained_for_tool_use` / `tool_use` in LM Studio's model list
- or from the allowlists `bbaLocalLlmBridge.ollama.toolCallingModels` / `bbaLocalLlmBridge.lmStudio.toolCallingModels`

Run `BBA LocalLLM Bridge: Inspect Tool Support` to see what each model reports and its context window.

Visibility modes:

- `balanced`: use server-reported tool support; assume support when the server reports nothing
- `strict`: only advertise tool calling when the server reports it or the model is allowlisted
- `all-chat-models`: advertise tool calling for every non-embedding model

### Context window

Agent mode sends a large system prompt plus dozens of tool definitions (often 15k+ tokens). Ollama's default context is only a few thousand tokens and it silently drops the start of the prompt, so the extension requests `num_ctx` from `bbaLocalLlmBridge.ollama.contextLength` (default 32768, capped at the model's own limit). Lower it if you run out of memory; values below 16384 usually break agent mode.

LM Studio fixes the context length when it loads a model. Load the model with at least 16k–32k context (in LM Studio's model load settings) for Agent mode.

### Recommended local models for agentic coding

Small models (3B–8B) can do simple read/edit/run loops but lose track on longer tasks. Coding-tuned models such as `qwen3-coder` or `qwen2.5-coder` (14B+) are much more reliable.

Models verified with the end-to-end test (`npm run e2e`: read a buggy file, fix it, run the test until it passes):

| Provider | Model | Result |
| --- | --- | --- |
| Ollama | `qwen3-coder:30b` | Passes; clean native tool calls |
| Ollama | `qwen2.5:3b` | Passes |
| LM Studio | `qwen3-8b` | Passes; clean native tool calls (trained for tool use) |
| LM Studio | `qwen2.5-coder-7b-instruct` | Passes, but its tool-call format varies between turns, so it sometimes skips a step |

In LM Studio, prefer models marked as trained for tool use. Others still work through LM Studio's default tool format and this extension's text fallback parser, but less reliably.

## More servers: llama.cpp and OpenAI-compatible

Besides Ollama and LM Studio, you can add any number of servers. Run `BBA LocalLLM Bridge: Add Server`, pick a type, a name and the URL.

- **llama.cpp**: run `llama-server -m model.gguf --jinja -c 32768` (default port 8080). `--jinja` turns on tool calling; recent builds enable it by default. The bridge reads the context size and the chat template's tool support from `/props`.
- **OpenAI-compatible**: anything that serves `/v1/models` and `/v1/chat/completions`, such as vLLM, LocalAI, Jan or KoboldCpp. These servers do not report their context size, so set `contextLength` for the server if it is not 32768.

The URL can be given with or without `/v1`. If a server needs an API key, use `BBA LocalLLM Bridge: Set Server API Key`; keys are kept in VS Code secret storage. Servers are stored in the `bbaLocalLlmBridge.servers` user setting, for example:

```json
"bbaLocalLlmBridge.servers": [
  { "name": "llama.cpp", "type": "llama.cpp", "baseUrl": "http://127.0.0.1:8080" },
  { "name": "vLLM", "type": "openai-compatible", "baseUrl": "http://127.0.0.1:8000/v1", "contextLength": 65536 }
]
```

Optional per-server fields: `enabled`, `contextLength`, `models` (allowlist) and `toolCallingModels`.

## Managing models

`BBA LocalLLM Bridge: Manage Models` lists every model from every server in one place, grouped by server, with tool support, context size and vision. Servers that are not running show why. Untick a model to hide it from the chat model picker; tick it again to bring it back.

Each model also gets recommendations, shown there, in `Inspect Tool Support` and in the model's tooltip in the picker: a warning when the context is too small for Agent mode (under 16k), when no tool calling was detected, or when the model is very small, and notes for reasoning, coding and vision models.

## Context usage and speed

After each request the status bar shows the model, how much of the context window the prompt used and how fast the reply came, for example `qwen3.5-9b · 12.3k/32.8k ctx (38%) · 25 tok/s`. It turns yellow at 90%: start a new chat or load the model with a larger context. Hover for time to first output and totals; click to open the diagnostics log. Numbers come from the server where it reports them (Ollama, LM Studio, llama.cpp); a `~` marks an estimate. Turn it off with `bbaLocalLlmBridge.showStatusBar`.

Token estimates are script-aware rather than characters/4, so non-English text and numbers are no longer undercounted, and they correct themselves per model from what the server reports.

## Images

Vision models accept images attached in chat. Vision is detected from the server: Ollama's `vision` capability, LM Studio's model list, llama.cpp started with `--mmproj`, or an OpenAI-compatible server that lists `image` input. Each image counts as about 768 tokens in the estimates.

## Security

- Server endpoints (`ollama.baseUrl`, `lmStudio.baseUrl`, `servers`) can only be set in user settings, never by a workspace, so opening a project cannot redirect your prompts and code elsewhere.
- Endpoints on this machine (`localhost`, `127.x`, `::1`) are used directly. Any other address, including a server on your local network, needs a one-time approval. Run `BBA LocalLLM Bridge: Reset Endpoint Approvals` to revoke them.
- If your LM Studio server needs an API key, set it with `BBA LocalLLM Bridge: Set LM Studio API Key`. It is stored in VS Code secret storage, not in settings.

## Troubleshooting

### See what is being sent

Run `BBA LocalLLM Bridge: Show Diagnostics`. Each request logs its size, tool count and names, context size, duration and any error, without prompts or file contents. To test one tool on its own, set `bbaLocalLlmBridge.diagnosticToolFilter` to e.g. `["read_file"]`, and clear it afterwards. More in [docs/VERIFICATION.md](docs/VERIFICATION.md).

### "Model ... rejected a request that included tools"

The server returned `400` for a request that carried tool definitions. Earlier versions silently retried without tools, which made Agent mode fall back to plain chat. Now the error is shown so you can act on it:

1. Run `BBA LocalLLM Bridge: Inspect Tool Support` and check the model.
2. Pick a model that supports tool calling, or update Ollama / LM Studio (older versions have weaker tool templates).
3. Use `strict` visibility mode to hide models whose servers do not report tool support.

### A model should support tools but does not appear as tool-capable

Use:

- `BBA LocalLLM Bridge: Inspect Tool Support`

If needed, explicitly allowlist the model:

- `bbaLocalLlmBridge.ollama.toolCallingModels`
- `bbaLocalLlmBridge.lmStudio.toolCallingModels`

## Project structure

- `src/extension.ts` registers the provider and commands (see [ARCHITECTURE.md](ARCHITECTURE.md) for all modules)
- `src/protocol` and `src/backends` hold the request/response logic, unit tested in `src/test`
- `src/e2e` holds the end-to-end agent loop test
- `images/icon.png` is the marketplace-safe extension icon
- `tsconfig.json` compiles to `out/`
- `.vscode/launch.json` and `.vscode/tasks.json` support `F5` debugging

## Typical local setup

### Ollama

1. Start Ollama.
2. Ensure `http://127.0.0.1:11434/api/tags` works locally.
3. Open VS Code chat and manage models.
4. Select a model from **BBA LocalLLM Bridge**.

### LM Studio

1. Start LM Studio local server.
2. Ensure `http://127.0.0.1:1234/v1/models` works locally.
3. Open VS Code chat and manage models.
4. Select a model from **BBA LocalLLM Bridge**.

## Commands

- `BBA LocalLLM Bridge: Manage Provider`
- `BBA LocalLLM Bridge: Refresh Models`
- `BBA LocalLLM Bridge: Inspect Tool Support`
- `BBA LocalLLM Bridge: Configure Chat Visibility`
- `BBA LocalLLM Bridge: Show Diagnostics`
- `BBA LocalLLM Bridge: Set LM Studio API Key`
- `BBA LocalLLM Bridge: Reset Endpoint Approvals`
- `BBA LocalLLM Bridge: Manage Models`
- `BBA LocalLLM Bridge: Add Server`
- `BBA LocalLLM Bridge: Remove Server`
- `BBA LocalLLM Bridge: Set Server API Key`

Click the status bar entry (last request) to open the diagnostics log.

## Development

1. Run `npm install`
2. Open this folder in VS Code
3. Press `F5` to launch the Extension Development Host
4. Open Chat and use the model picker

Useful commands:

- `npm test` runs the unit tests (`src/test`, Node's built-in test runner)
- `npm run check` compiles, lints and tests
- `npm run e2e` launches VS Code with the extension and runs a real read → edit → run tool loop against a local model. Defaults to `ollama::qwen2.5:3b`; set `E2E_MODEL` (for example `ollama::qwen3-coder:30b`, `lmstudio::<model id>`, or `server:<server id>::<model id>` together with `E2E_SERVERS`, a JSON list of servers) and `VSCODE_EXECUTABLE` to use an installed VS Code. `E2E_TASK=vision` instead sends an image and checks a vision model describes it.
- `npm run package`

Releases are published by GitHub Actions with Marketplace Trusted Publishing (OIDC, no stored token) when a version tag such as `v0.1.2` is pushed for a commit on `main`. See [docs/RELEASING.md](docs/RELEASING.md).

## Notes

The provider API used here is documented by VS Code:

- [Language Model Chat Provider API](https://code.visualstudio.com/api/extension-guides/ai/language-model-chat-provider)
- [AI language models in VS Code](https://code.visualstudio.com/docs/agent-customization/language-models)
