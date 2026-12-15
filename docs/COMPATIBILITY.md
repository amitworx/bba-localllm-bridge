# Compatibility

What 1.0.0 was tested with, and how. "Live" means a real model on a real server; "fake" means the scripted fake servers in `src/e2e/fakeServer.ts`, which speak each server's API and check every request (tools present, tool results correlated, argument types right for that API).

## VS Code and operating systems

| Platform | VS Code | How | Result |
| --- | --- | --- | --- |
| Windows 11 x64 | 1.150.0 | Live (Ollama, LM Studio, llama.cpp) and fake, on a desktop | Pass |
| Windows Server x64 (GitHub Actions `windows-latest`) | 1.150.0 | Fake, in CI on every push | Pass |
| macOS arm64 (GitHub Actions `macos-latest`) | 1.150.0 | Fake, in CI on every push | Pass |
| Ubuntu x64 (GitHub Actions `ubuntu-latest`) | 1.150.0 | Fake, in CI on every push | Pass |
| Ubuntu x64 (GitHub Actions) | 1.105.0, the oldest version `engines.vscode` accepts | Fake, in CI on every push | Pass |

Not tested: Remote (SSH, WSL, Dev Containers, Codespaces), VS Code Insiders, VS Code for the Web, Linux arm64.

## Servers

| Server | Version tested | API used | Live | Fake |
| --- | --- | --- | --- | --- |
| Ollama | 0.40.22 (also 0.40.19 for 0.1.x) | `/api/tags`, `/api/show`, `/api/chat` (NDJSON) | Agent loop, full built-in tool set, images, usage and timings | Agent loop, images |
| LM Studio | 0.4.31 | `/api/v1/models` (falls back to `/api/v0/models`, `/v1/models`), `/v1/chat/completions` (SSE) | Agent loop, full built-in tool set, images, usage | Agent loop, full built-in tool set |
| llama.cpp `llama-server` | build 13171 (Vulkan, winget `ggml.llamacpp`) | `/v1/models`, `/props`, `/v1/chat/completions` | Agent loop, full built-in tool set, images (`--mmproj`), usage and timings | Agent loop, images |
| OpenAI-compatible | LM Studio's `/v1` used as a generic server | `/v1/models`, `/v1/chat/completions` | Agent loop (0.2.0) | Agent loop with tool calls written as text |

The extension uses only long-standing endpoints of each server. Other OpenAI-compatible servers (vLLM, LocalAI, Jan, KoboldCpp) should work if they implement streaming chat completions with `tools`; they were not tested.

## Models

Live end-to-end results (read a buggy file, fix it, run its test until it passes; `npm run e2e`):

| Server | Model | Context | Result |
| --- | --- | --- | --- |
| Ollama | qwen2.5:3b | 16384 (12288 input) | Pass in 3 tool calls (0.1.0 and 1.0.0) |
| Ollama | qwen3.5:9b | 32768 | Pass in 4 tool calls, also with VS Code's 42 built-in tools offered; reads images (1.0.0) |
| Ollama | qwen3-coder:30b | 16384 | Pass, 5 tool calls (0.1.0) |
| LM Studio | qwen3-8b | 40960 | Pass, native tool calls (0.1.0) |
| LM Studio | qwen2.5-coder-7b-instruct | 32768 | Pass, but its text tool-call format varies and it sometimes skips a step (0.1.0) |
| LM Studio | qwen3.5-9b | 32768 | Pass in 4 tool calls, also with VS Code's 42 built-in tools offered; reads images (1.0.0) |
| LM Studio | gemma-4-e4b-it | 32768 | Pass in 3 tool calls; reads images (1.0.0) |
| LM Studio | ministral-3-3b-instruct-2512 | 32768 | Pass in 3 tool calls; reads images (1.0.0) |
| LM Studio | glm-4.6v-flash | 32768 | **Fails** the agent loop: after the first tool result it repeats the same `read_file` call until the reply hits its length limit, also when sent directly to LM Studio without the extension, so it is a model or template problem. Reads images. Not recommended for Agent mode (1.0.0) |
| llama.cpp | Qwen3.5-9B Q4_K_M, `--jinja` | 32768 | Pass in 4 tool calls, also with the 42 built-in tools offered; reads images with `--mmproj` (1.0.0) |
| OpenAI-compatible (LM Studio `/v1`) | qwen3.5-9b | 32768 | Pass in 4 tool calls (0.2.0) |

The "42 built-in tools" run (`E2E_TASK=fulltools`) offers every tool VS Code's built-in extensions register, about 50 KB of real tool schemas, next to the three task tools, as Agent mode does. It checks that real schemas pass each server's tool handling and that the prompt fits the context.

## Hardware used for live tests

Windows 11 Pro, NVIDIA RTX A2000 6 GB. Earlier 0.1.x results were CPU only.

## How to add a result

Run `npm run e2e` with your server and model (see the README's Development section), then add a row here and the details to [VERIFICATION.md](VERIFICATION.md).
