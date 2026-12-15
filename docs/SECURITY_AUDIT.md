# Security audit for 1.0.0 (2026-12-15)

Scope: the extension source at the 0.3.0 release (`src/extension.ts`, `src/backends`, `src/protocol`), the manifest, the dependency tree and the release workflows. Method: code review of every path that sends data or handles a server's reply, with each fix added test-first (`src/test/security.test.ts`). The 0.1.2 audit (workspace trust, secret storage, endpoint consent, cancellation) is the baseline; its fixes were re-checked here.

## Threat model

1. A cloned workspace tries to send your prompts and code to a server of its choosing, or to change what the model is offered.
2. A configured server is compromised or misbehaves: it redirects, sends huge or endless replies, or answers with tool calls you did not expect.
3. Secrets (API keys) or private content leak into settings, logs or error messages.
4. Content the model reads (a file, a tool result) contains instructions meant to hijack the agent (prompt injection).

## Findings

| ID | Finding | Severity | Status |
| --- | --- | --- | --- |
| A1 | `fetch` followed HTTP redirects. An approved or local server could answer `307` and the prompt (with code and an API key header on same-origin hops) would be re-sent to an address the user never approved. | Medium | Fixed: every request uses `redirect: 'error'`. Tested against real local servers. |
| A2 | Error replies were read whole and placed in the error message, so a server could make the extension hold and display an unbounded body. | Low | Fixed: at most 2000 characters are read. |
| A3 | Stream lines and JSON documents had no size limit; a server sending a line with no end would grow memory until the extension host failed. | Low | Fixed: a stream line over 16 MiB, or a JSON document over 8 MiB, stops the request with an error. |
| A4 | `diagnosticToolFilter` could be set by a workspace, which would silently remove tools from every Agent request in that folder. | Low | Fixed: user settings only (`machine` scope) and restricted in untrusted workspaces. A manifest test now checks all sensitive settings. |
| A5 | Dev dependencies had advisories (cross-spawn, js-yaml, brace-expansion, qs and others). | Low (build-time only; the published extension has no runtime dependencies) | Fixed with `npm audit fix`, except `minimatch` inside `@vscode/vsce` 4.1.1 (latest), which has no compatible fixed version. Accepted: it only globs our own packaging patterns, and every VSIX is checked file by file before publishing. |

## Checked and found sound

- Endpoint validation: only `http(s)` URLs without credentials, query or fragment. Classification is fail-safe: anything not clearly `localhost`, `127.x` or `::1` (including `0.0.0.0`, `localhost.` and IPv4-mapped IPv6) needs approval. `127.1`-style and decimal forms are normalised by the URL parser before classification.
- Workspace Trust: `ollama.baseUrl`, `lmStudio.baseUrl`, `lmStudio.apiKey`, `servers` and now `diagnosticToolFilter` are `machine` scoped and restricted. The e2e test plants hostile values in workspace settings and checks they are ignored.
- Secrets: API keys live in VS Code secret storage and are sent only as an `Authorization` header to their own server. A key left in settings is moved to secret storage. Keys never appear in URLs, logs or error messages.
- Tool calls: the extension never executes tools. Text-format tool calls are converted only when they name a tool offered in that request; anything else stays visible text. Malformed arguments become `{}` and VS Code's schema validation reports the problem back to the model.
- Diagnostics: only counts, sizes, timings, model ids and tool names are logged (`describeRequest`, the completion event). Tests check that message text never appears.
- Model names from servers are shown as plain text; VS Code renders `$(icon)` syntax in quick pick labels, which is cosmetic only.
- Release pipeline: actions pinned by commit SHA, `persist-credentials: false`, Marketplace publishing by OIDC with a protected environment that needs a person's approval, and no long-lived publishing token.

## Residual risks

- **Prompt injection** (threat 4) cannot be solved in a model bridge. The defence is VS Code's tool approval; keep approvals on for terminal and file-writing tools, especially with small local models.
- An approved non-local endpoint sees everything you send. Use HTTPS for anything that leaves your machine; plain `http` to a LAN server is readable on that network.
- A per-server API key follows the server's id. If you change a server's URL but keep its name, the stored key is sent to the new URL (after approval if it is not local).
