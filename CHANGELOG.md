# Changelog

## 1.0.0

Stable release.

- Security audit (docs/SECURITY_AUDIT.md): redirects are refused, so a server cannot forward your prompt to an address you did not approve; error replies, stream lines and model lists have size limits; `diagnosticToolFilter` is now user-only and restricted in untrusted workspaces. Dev dependency advisories fixed. New SECURITY.md with how to report a vulnerability.
- Stable provider interface: every server type is an adapter with the same three operations (list models, plan context, chat). Model ids, setting names and the `servers` schema are unchanged and now stable.
- Cross-platform verification: CI runs a real VS Code with the extension against scripted fake Ollama, LM Studio, llama.cpp and OpenAI-compatible servers on Linux, Windows and macOS, and on the oldest supported VS Code (1.105).
- Verified live with VS Code's full built-in tool set (42 tools) offered next to the task tools, on Ollama, LM Studio and llama.cpp; more models tested (docs/COMPATIBILITY.md).
- Compatibility matrix (docs/COMPATIBILITY.md) and rewritten user docs: setup for each server, settings and commands reference, troubleshooting, FAQ, privacy.

## 0.3.0

Intelligence and usability.

- Better token estimates: counts are now script-aware instead of characters/4, checked against a real tokenizer (Qwen3.5). Chinese, Hindi and other non-Latin text was undercounted by about 1.7 times before, and numbers by over 3 times; English and code are now within a few percent. Estimates then correct themselves per model from the prompt sizes the server reports.
- Context usage indicator: after each request the status bar shows the model, how much of its context window the prompt used, and the reply speed. It turns yellow at 90%. Click it to open the diagnostics log; turn it off with `bbaLocalLlmBridge.showStatusBar`.
- Performance metrics: tokens per second and time to first output, from the server's own counts and timings where it reports them (Ollama, LM Studio, llama.cpp) and estimated otherwise. The diagnostics log records them too (counts and timings only).
- Image input: vision models accept images attached in chat. Images are sent to Ollama, LM Studio, llama.cpp (with `--mmproj`) and OpenAI-compatible servers; vision is detected from the server.
- Model recommendations: the model tooltip, `Manage Models` and `Inspect Tool Support` warn about a context too small for Agent mode, missing tool calling or very small models, and note reasoning, coding and vision models.

## 0.2.0

Provider expansion.

- New `bbaLocalLlmBridge.servers` setting: add any number of llama.cpp (`llama-server`) and generic OpenAI-compatible servers (vLLM, LocalAI, Jan, KoboldCpp and others) next to Ollama and LM Studio. URLs work with or without `/v1`.
- llama.cpp: the running context (`/v1/models` `meta.n_ctx`, else `/props`), vision and the chat template's tool support are read from the server; models show their file name instead of the full path.
- New commands: `Add Server`, `Remove Server` and `Set Server API Key`. Per-server API keys are kept in VS Code secret storage.
- New `Manage Models` command: every model from every server in one list, with tool support, context and status, and a tick box to show or hide each model in the picker (`bbaLocalLlmBridge.hiddenModels`).
- The servers setting follows the same rules as the other endpoints: user settings only, restricted in untrusted workspaces, and servers not on this machine need a one-time approval. Invalid entries are reported, not guessed at.
- Model ids in the picker are unchanged for Ollama and LM Studio; custom servers use `server:<id>::<model>`.

## 0.1.2

Security and stability fixes from the code audit.

- Workspace Trust: server endpoints and the API key can only be set in user (or remote) settings, so a workspace cannot redirect prompts and code to another server. Untrusted workspaces are now declared as limited support with these settings restricted.
- Endpoint validation and consent: base URLs must be plain http(s) URLs without credentials or query strings. Endpoints that are not on this machine (LAN or internet) need a one-time approval before anything is sent. `Reset Endpoint Approvals` forgets them.
- The LM Studio API key now lives in VS Code secret storage (`Set LM Studio API Key` command). A key in settings is moved there automatically.
- Cancellation: cancelling a chat now stops a streaming reply, and a stalled stream times out instead of hanging (the timeout is now per gap between chunks). Requests that are already cancelled are never sent.
- Changing any extension setting immediately clears the model cache and refreshes the model picker.
- Fixed the Open Settings filter to use the published extension id.

## 0.1.1

- Added `BBA LocalLLM Bridge: Show Diagnostics`: one privacy-preserving JSON line per request (sizes, counts, tool names, duration, error type; never prompts, file contents or arguments)
- Added the `bbaLocalLlmBridge.diagnosticToolFilter` setting to isolate specific tools while debugging
- Added project docs (AGENTS, ARCHITECTURE, PROJECT, ROADMAP, docs/VERIFICATION) and a CI check workflow, merged from the earlier tool-contract branch
- LM Studio: handle tool calls from models not trained for tool use (wrapper tags, fenced or multiple JSON calls), and stop hiding those models from Agent mode

## 0.1.0

- Fixed tool calling with LM Studio and other OpenAI-compatible servers: tool-call arguments are sent as JSON strings and tool results carry `tool_call_id`, so the turn after a tool call no longer fails with `400`
- Removed the silent retry without tools; a rejected tool request now shows a clear error instead of quietly turning Agent mode into plain chat
- Ollama: read tool support and context length from `/api/show` and send `num_ctx` (new setting `bbaLocalLlmBridge.ollama.contextLength`, default 32768) so agent prompts are no longer truncated at 4096 tokens
- LM Studio: read tool support and loaded context length from `/api/v1/models` (falls back to `/api/v0/models` and `/v1/models`)
- Convert tool calls that models write as text (`<tool_call>` JSON, Qwen3-Coder XML, Mistral `[TOOL_CALLS]`, bare JSON) into real tool calls
- Stream responses when tools are enabled
- Added unit tests (`npm test`) and an end-to-end agent loop test in a real VS Code (`npm run e2e`)

## 0.0.3

- Added `Configure Chat Visibility` command to make model visibility in Chat easier to understand and control
- Added `bbaLocalLlmBridge.chatModelVisibility` with `balanced`, `strict`, and `all-chat-models` modes
- Improved default UX so likely chat models can appear in Chat without requiring users to manually edit tool-calling allowlists

## 0.0.2

- Fixed LM Studio chat failures for models that reject tool payloads on normal chat turns
- Added automatic retry without tool payloads when a provider returns `400 Bad Request`
- Made tool-calling opt-in by metadata or explicit allowlist instead of broad model-name heuristics

## 0.0.1

- Initial scaffold for the BBA LocalLLM Bridge VS Code extension
- Local model discovery for Ollama and LM Studio
- Chat model provider integration for the VS Code model picker
- Publishable project structure with TypeScript, linting, and packaging scripts
