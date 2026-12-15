# Architecture

VS Code owns chat context, tool execution and approval. Agent mode runs the tool loop; this extension is a `LanguageModelChatProvider` that translates each request and response for a local server.

## Modules

| File | Responsibility |
| --- | --- |
| `src/extension.ts` | Registers the provider and commands, reads settings, asks for endpoint approval, converts VS Code message parts to a neutral transcript, shows the status bar and writes diagnostics. Only file that imports `vscode`. |
| `src/backends/providers.ts` | **The provider interface.** One `ProviderAdapter` per server kind (`ollama`, `lmstudio`, `openai`, `llamacpp`): `listModels` (ids, tool support, vision, trained and running context), `contextLength` (what to plan for, given the user's setting) and `chat` (wire protocol and options such as usage reporting). `extension.ts` only talks to servers through it. |
| `src/protocol/messages.ts` | Neutral transcript to wire format. OpenAI/LM Studio: string `arguments`, `tool_call_id` on results, one assistant message with text and calls. Ollama: object `arguments`, `tool_name` on results. |
| `src/protocol/metadata.ts` | Parses Ollama `/api/show` and LM Studio `/api/v1/models` (falls back to `/api/v0/models`, `/v1/models`); decides tool advertisement and context window. |
| `src/protocol/textToolCalls.ts` | Streaming fallback parser for tool calls written as text: `<tool_call>` JSON, Qwen3-Coder `<function=...>` XML, Mistral `[TOOL_CALLS]`, bare/fenced/wrapped JSON. Only offered tool names are converted; everything else stays text. |
| `src/protocol/tokens.ts` | Script-aware token estimates for messages, tool calls, images and tool schemas, plus a per-model correction learned from server-reported prompt sizes. |
| `src/protocol/metrics.ts` | Summarises a finished request (prompt and reply tokens, tokens per second, time to first output, context use) for the status bar and diagnostics. |
| `src/protocol/recommendations.ts` | Model advice from discovered facts: context too small for Agent mode, no tool calling, very small models, reasoning, coding and vision models. |
| `src/protocol/servers.ts` | Custom servers (`servers` setting): validates profiles, parses OpenAI `/v1/models` and llama.cpp `/props`, plans the reported context, encodes `source::model` ids, and edits the setting for Add/Remove Server and Manage Models. |
| `src/protocol/diagnostics.ts` | Privacy-preserving request description and the opt-in diagnostic tool filter. |
| `src/release/*` | Release gates for `.github/workflows/publish.yml`, driven by `cli.ts`. Not shipped in the VSIX. See docs/RELEASING.md. <br>• `releaseCheck.ts`: tag, version, changelog and VSIX allowlist. <br>• `releaseSource.ts`: first-parent source policy and version ordering. <br>• `publication.ts`: Marketplace publication state, fail-closed. <br>• `releasePlan.ts`: GitHub release recovery, with the Marketplace copy as the source of truth. <br>• `workflowScripts.ts`: extracts `run:` scripts for tests and ShellCheck. |
| `src/backends/chat.ts` | HTTP clients for Ollama `/api/chat` (NDJSON) and OpenAI-compatible `/v1/chat/completions` (SSE). Always streams; assembles streamed tool-call deltas; reports usage; surfaces in-stream errors. Refuses redirects and caps reply sizes. |
| `src/e2e/fakeServer.ts` | Scripted fake Ollama, LM Studio, OpenAI-compatible and llama.cpp servers for `npm run e2e:fake` and unit tests. Checks every request and plays the agent. |

## Adding a server type

Add a `ProviderKind` and an adapter in `src/backends/providers.ts` (reusing `runOllamaChat` or `runOpenAiChat` when the wire protocol matches), a fake for it in `src/e2e/fakeServer.ts`, and tests in `src/test/providers.test.ts`. If it is configured through the `servers` setting, map its `type` in `SERVER_TYPES` (`src/protocol/servers.ts`) and the manifest schema. Nothing in the request path needs to change.

The adapter interface, the `servers` setting schema, model ids (`ollama::<model>`, `lmstudio::<model>`, `server:<id>::<model>`) and setting names are stable from 1.0.0: changes to them are breaking and need a major version.

## Request flow

1. VS Code calls `provideLanguageModelChatResponse` with messages, tools and tool mode.
2. Tools are offered only when the model advertises tool calling; the optional diagnostic filter can narrow them.
3. Messages become a neutral transcript, then the provider's wire format.
4. Ollama requests carry `options.num_ctx` (setting `ollama.contextLength`, default 32768, capped at the model's limit). LM Studio's context is fixed at model load and is reported, not set.
5. The streamed reply is reported as `LanguageModelTextPart` and `LanguageModelToolCallPart`. When tools were offered, text passes through the fallback parser first.
6. HTTP 400 on a tool-bearing request raises `ToolRequestRejectedError`; there is no silent retry without tools.

## Tool advertisement

Allowlist (if set) wins (per server for custom servers). Otherwise the server's report decides: Ollama `capabilities` contains `tools`; LM Studio `trained_for_tool_use`. llama.cpp: `chat_template_caps` from `/props` when exactly one model is served; generic OpenAI-compatible servers report nothing, so they are unknown. LM Studio offers tools to every LLM through its default format, so "not trained" is treated as unknown. Unknown means advertised in `balanced` mode and not in `strict` mode; `all-chat-models` advertises every non-embedding model.

## Tests

- `npm test`: unit tests for every module above, with fake `fetch` responses.
- `npm run e2e:fake`: a real VS Code with the extension against the fake servers: the agent loop on all four kinds, images on two, and VS Code's full built-in tool set on one. CI runs it on Linux, Windows and macOS, and on the oldest supported VS Code.
- `npm run e2e`: the same against a real local model. `E2E_TASK=vision` sends an image; `E2E_TASK=fulltools` also offers every tool VS Code's built-in extensions register (about 40 real schemas).
