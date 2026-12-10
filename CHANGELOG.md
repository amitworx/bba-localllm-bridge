# Changelog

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
