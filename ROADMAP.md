# Roadmap

| ID | Milestone | Status |
| --- | --- | --- |
| M0 | Trace failures and establish a test baseline | Done: diagnosis reproduced against live Ollama; unit tests and CI. |
| M1 | Correct tool-call history for both servers | Done (0.1.0): string args and `tool_call_id` for LM Studio, object args and `tool_name` for Ollama. |
| M2 | Honest capabilities and context | Done (0.1.0): `/api/show` and LM Studio `/api/v1/models` metadata; Ollama `num_ctx` (default 32768); no silent tool drop. |
| M3 | Streaming and text-format tool calls | Done (0.1.0): streaming with tools; fallback parser for `<tool_call>`, Qwen3-Coder XML, `[TOOL_CALLS]`, bare/fenced/wrapped JSON. |
| M4 | Live acceptance | Done for the e2e loop: Ollama qwen2.5:3b and qwen3-coder:30b, LM Studio qwen3-8b and qwen2.5-coder-7b. Pending: Copilot Agent mode in the Chat panel with its full built-in tool set. |
| M5 | Diagnostics | Done (0.1.1): opt-in Show Diagnostics log (sizes, counts, tool names only) and diagnostic tool filter. |
| M6 | Next | Model-specific token counting; warn when a request is likely to exceed the context; image input; a harmless live capability probe per model. |
