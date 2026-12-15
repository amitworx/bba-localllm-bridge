# BBA LocalLLM Bridge

## Goal

A reliable VS Code language-model provider for local models (Ollama, LM Studio, llama.cpp and OpenAI-compatible servers) that supports both chat (Ask) and agentic coding in Agent mode: reading and editing files, running commands and multi-step tool loops.

## Scope

Discover models and their real capabilities, preserve Ask text and attached context, translate messages and tool schemas for each server, return tool calls to VS Code, keep tool results correlated, and report failures clearly. VS Code owns tool execution, permissions and Agent orchestration.

## Acceptance

- Ask works without tools on both servers.
- Tool-call history round-trips: LM Studio gets JSON-string arguments and `tool_call_id`; Ollama gets object arguments and `tool_name`.
- Agent prompts are not truncated by a small default context on Ollama.
- A server rejecting a tool request produces a visible error, never a silent downgrade to chat.
- Tool calls a model writes as text are converted only when they call an offered tool.
- A real read, edit and run loop passes in VS Code (`npm run e2e`) on at least one Ollama and one LM Studio model.

## Status

All acceptance items pass as of 2026-12-15 (version 1.0.0), on Ollama, LM Studio, llama.cpp and OpenAI-compatible servers. See docs/VERIFICATION.md and docs/COMPATIBILITY.md for evidence and ROADMAP.md for what is next.
