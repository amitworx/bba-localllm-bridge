# Agent instructions

- Read PROJECT.md, ARCHITECTURE.md, ROADMAP.md and docs/VERIFICATION.md before changing code.
- Work test-first: add a failing unit test (`src/test`, Node's built-in runner) before a fix, then make it pass.
- Run `npm run check` (compile, lint, unit tests) before every commit. For changes to request/response handling, also run `npm run e2e` against a real local model and record the result in docs/VERIFICATION.md.
- Keep protocol logic in `src/protocol` and `src/backends` free of `vscode` imports so it stays unit-testable; `src/extension.ts` only adapts VS Code types.
- VS Code owns tool execution, approval and argument validation. The bridge never executes tools itself.
- Never silently drop tools or downgrade an Agent request to plain chat. Surface errors instead.
- Only convert text-format tool calls to real calls when they name a tool that was offered in that request; anything else stays visible text.
- Diagnostics may record counts, sizes and tool names, never prompts, file contents, response text, argument values or credentials.
- Report honestly: say what was verified live, with which model and server, and what was not.
