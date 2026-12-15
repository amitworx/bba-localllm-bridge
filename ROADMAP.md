# Roadmap

| ID | Milestone | Status |
| --- | --- | --- |
| M0 | Trace failures and establish a test baseline | Done: diagnosis reproduced against live Ollama; unit tests and CI. |
| M1 | Correct tool-call history for both servers | Done (0.1.0): string args and `tool_call_id` for LM Studio, object args and `tool_name` for Ollama. |
| M2 | Honest capabilities and context | Done (0.1.0): `/api/show` and LM Studio `/api/v1/models` metadata; Ollama `num_ctx` (default 32768); no silent tool drop. |
| M3 | Streaming and text-format tool calls | Done (0.1.0): streaming with tools; fallback parser for `<tool_call>`, Qwen3-Coder XML, `[TOOL_CALLS]`, bare/fenced/wrapped JSON. |
| M4 | Live acceptance | Done for the e2e loop: Ollama qwen2.5:3b and qwen3-coder:30b, LM Studio qwen3-8b, qwen2.5-coder-7b and qwen3.5-9b, llama.cpp Qwen3.5-9B. 1.0.0: also Ollama qwen3.5:9b and more LM Studio models, and the loop passes with VS Code's 42 built-in tools offered (Ollama, LM Studio, llama.cpp). Still manual: Agent mode typed into the Chat panel itself. |
| M5 | Diagnostics | Done (0.1.1): opt-in Show Diagnostics log (sizes, counts, tool names only) and diagnostic tool filter. |
| M6 | Next | Done in 0.3.0: script-aware token estimates, context warning, image input. Open: a harmless live capability probe per model. |

## Release plan (from the December 2026 audit)

| Version | Theme | Items | Status |
| --- | --- | --- | --- |
| 0.1.2 | Security and stability | Workspace Trust hardening; secure credential storage; settings identifier fix; cancellation regression tests; endpoint validation; cache invalidation on settings change | Done |
| 0.2.0 | Provider expansion | Generic OpenAI-compatible endpoints; llama.cpp support; local and self-hosted provider profiles; improved model management | Done (verified live on llama.cpp and an OpenAI-compatible endpoint; see docs/VERIFICATION.md) |
| 0.3.0 | Intelligence and usability | Multimodal models; better token estimation (model-aware instead of characters/4); context usage indicators; performance metrics; model-specific recommendations | Done (verified live on LM Studio and llama.cpp, see docs/VERIFICATION.md) |
| 1.0.0 | Stable release | Compatibility matrix; security audit; cross-platform verification; complete user docs; stable provider interfaces | Done (see docs/COMPATIBILITY.md, docs/SECURITY_AUDIT.md and docs/VERIFICATION.md) |
