# BBA LocalLLM Bridge

Use local models from Ollama, LM Studio, llama.cpp or any OpenAI-compatible server in VS Code chat and Agent mode, including tool calling for agentic coding: reading and editing files, running commands and multi-step tool loops.

Everything stays on your machine unless you point the extension at another server yourself. There is no telemetry.

## Features

- **All your local servers in one model picker**: Ollama, LM Studio, llama.cpp (`llama-server`) and OpenAI-compatible servers such as vLLM, LocalAI, Jan or KoboldCpp. Add as many servers as you like.
- **Agent mode tool calling**: tool definitions and results are translated correctly for each server's API, with streaming. Tool calls that a model writes as text (`<tool_call>` JSON, Qwen3-Coder XML, Mistral `[TOOL_CALLS]`, bare JSON) are converted into real calls when they name a tool that was offered.
- **Honest capabilities**: tool support, vision and context size are read from each server, so a model shows up in Agent mode only when it can call tools (configurable).
- **Right-sized context**: Ollama gets a real context window (`num_ctx`) instead of its small default, so long agent prompts are not cut off.
- **Images** for vision models.
- **Context and speed in the status bar** after each request, with a warning when the context window is nearly full.
- **Model advice**: warnings when a model's context is too small for Agent mode, it has no tool calling, or it is very small.
- **Safe by default**: workspaces cannot redirect your prompts to another server, non-local servers need your approval, API keys live in VS Code secret storage. See [SECURITY.md](SECURITY.md).

## Requirements

- VS Code 1.105 or later, with chat available.
- At least one local model server. A GPU helps a lot; on a 6 GB GPU, 7B to 9B models at 4-bit quantisation work well.

## Quick start

### Ollama

1. Install [Ollama](https://ollama.com) and pull a model that supports tools, for example `ollama pull qwen3:8b`.
2. In VS Code, open Chat, open the model picker and choose a model under **BBA LocalLLM Bridge**.

The extension asks Ollama for a 32768-token context (`bbaLocalLlmBridge.ollama.contextLength`), capped at the model's own limit. Lower it if you run out of memory.

### LM Studio

1. In [LM Studio](https://lmstudio.ai), download a model (prefer ones marked as trained for tool use) and start the local server (Developer tab, default port 1234).
2. Load the model with at least 16k context, ideally 32k. LM Studio fixes the context when it loads a model.
3. Pick the model under **BBA LocalLLM Bridge** in Chat.

If you turned on authentication in LM Studio, run **BBA LocalLLM Bridge: Set LM Studio API Key**.

### llama.cpp

1. Start the server with tool calling and enough context:

   ```
   llama-server -m model.gguf --jinja -c 32768
   ```

   Add `--mmproj <projector>.gguf` for image input. The default port is 8080.
2. Run **BBA LocalLLM Bridge: Add Server**, choose **llama.cpp** and keep `http://127.0.0.1:8080`.

The extension reads the running context, vision and the chat template's tool support from the server. Models are shown by their file name.

### Other OpenAI-compatible servers

Run **BBA LocalLLM Bridge: Add Server**, choose **OpenAI-compatible**, and enter the server's URL (with or without `/v1`). Anything that serves `/v1/models` and `/v1/chat/completions` works. These servers usually do not report their context size; if yours is not 32768, set `contextLength` on the server entry. For a server that needs a key, run **BBA LocalLLM Bridge: Set Server API Key**.

Servers are stored in the `bbaLocalLlmBridge.servers` user setting:

```json
"bbaLocalLlmBridge.servers": [
  { "name": "llama.cpp", "type": "llama.cpp", "baseUrl": "http://127.0.0.1:8080" },
  { "name": "vLLM", "type": "openai-compatible", "baseUrl": "http://127.0.0.1:8000/v1", "contextLength": 65536 }
]
```

Optional per-server fields: `enabled`, `contextLength`, `models` (only show these) and `toolCallingModels`.

## Using it

### Ask and Agent mode

Ask mode works with every chat model. Agent mode needs a model that advertises tool calling; VS Code then runs the tool loop, asks for your approval and executes the tools. The extension only translates requests and replies; it never runs a tool itself.

Which models advertise tool calling is set by **BBA LocalLLM Bridge: Configure Chat Visibility**:

- **Balanced** (default): use the tool support each server reports, and assume support when it reports nothing.
- **Strict**: only models the server reports as tool-capable, or that you allowlist.
- **All chat models**: every model except embedding and rerank models.

Run **BBA LocalLLM Bridge: Inspect Tool Support** to see what each server reports for each model, and why.

### Managing models

**BBA LocalLLM Bridge: Manage Models** lists every model from every server, grouped by server, with tool support, context size, vision and advice. Servers that are not running say why. Untick a model to hide it from the picker.

### Images

Attach an image in chat to send it to a vision model. Vision is detected from the server: Ollama's `vision` capability, LM Studio's model list, llama.cpp started with `--mmproj`, or an OpenAI-compatible server that lists `image` input.

### Context usage and speed

After each request the status bar shows the model, how much of its context window the prompt used, and how fast the reply came, for example `qwen3.5-9b · 12.3k/32.8k ctx (38%) · 25 tok/s`. It turns yellow at 90%: start a new chat or load the model with a larger context. Hover for time to first output and totals; click to open the diagnostics log. Numbers come from the server where it reports them (Ollama, LM Studio, llama.cpp); a `~` marks an estimate. Turn it off with `bbaLocalLlmBridge.showStatusBar`.

Token estimates for VS Code's context budgeting account for the script being counted (English, code, CJK, other scripts, digits) and correct themselves per model from the prompt sizes the server reports.

## Choosing a model

Agent mode sends a large system prompt and dozens of tool definitions, often 15k tokens before your code. Use at least 16k context, ideally 32k.

Small models (3B to 8B) handle simple read, edit and run loops but lose track on longer tasks. Coding-tuned models of 14B and up (for example `qwen3-coder`) are much more reliable. Models verified with the end-to-end test (read a buggy file, fix it, run the test until it passes):

| Server | Model | Result |
| --- | --- | --- |
| Ollama | `qwen3-coder:30b` | Passes; clean native tool calls |
| Ollama | `qwen2.5:3b` | Passes |
| LM Studio | `qwen3-8b` | Passes; clean native tool calls |
| Ollama | `qwen3.5:9b` | Passes, including images and with VS Code's 42 built-in tools offered |
| LM Studio | `qwen3.5-9b` | Passes, including images |
| LM Studio | `gemma-4-e4b-it`, `ministral-3-3b-instruct-2512` | Pass, including images |
| LM Studio | `glm-4.6v-flash` | Fails in Agent mode: repeats the same tool call (a model or template problem); fine for images in Ask mode |
| LM Studio | `qwen2.5-coder-7b-instruct` | Passes, but its tool-call format varies, so it sometimes skips a step |
| llama.cpp | Qwen3.5-9B Q4_K_M (`--jinja`) | Passes, including images with `--mmproj` |

The full list of tested servers, versions and platforms is in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

## Settings

Open Settings and search for `BBA LocalLLM Bridge`. Settings marked *user only* cannot be set by a workspace.

| Setting | Default | What it does |
| --- | --- | --- |
| `chatModelVisibility` | `balanced` | Which models advertise tool calling (see above). |
| `requestTimeoutMs` | `120000` | How long to wait for a server before giving up; while a reply streams, this is the longest gap between chunks. |
| `showStatusBar` | `true` | Show context use and speed of the last request. |
| `ollama.enabled` | `true` | Use Ollama. |
| `ollama.baseUrl` | `http://127.0.0.1:11434` | Ollama's address. *User only.* |
| `ollama.contextLength` | `32768` | Context requested from Ollama, capped at the model's limit. |
| `ollama.models` | `[]` | Only show these Ollama models. Empty shows all. |
| `ollama.toolCallingModels` | `[]` | Only these Ollama models advertise tool calling. Empty uses what Ollama reports. |
| `lmStudio.enabled` | `true` | Use LM Studio. |
| `lmStudio.baseUrl` | `http://127.0.0.1:1234` | LM Studio's address. *User only.* |
| `lmStudio.models` | `[]` | Only show these LM Studio models. |
| `lmStudio.toolCallingModels` | `[]` | Only these LM Studio models advertise tool calling. |
| `servers` | `[]` | llama.cpp and OpenAI-compatible servers (see above). *User only.* |
| `hiddenModels` | `[]` | Models hidden from the picker; edited by Manage Models. |
| `defaultProvider` | `ollama` | Provider offered first in Manage Provider. |
| `diagnosticToolFilter` | `[]` | Debugging only: send just these tools. *User only.* |

All settings start with `bbaLocalLlmBridge.`. API keys are not settings: use the commands below.

## Commands

| Command | What it does |
| --- | --- |
| Manage Provider | One menu for everything below. |
| Manage Models | See and choose which models appear, across all servers. |
| Add Server / Remove Server | Add or remove a llama.cpp or OpenAI-compatible server. |
| Set Server API Key / Set LM Studio API Key | Store a key in VS Code secret storage. |
| Inspect Tool Support | What each server reports for each model, and the resulting tool support and context. |
| Configure Chat Visibility | Choose balanced, strict or all chat models. |
| Refresh Models | Forget the cached model list and ask the servers again. |
| Show Diagnostics | Open the diagnostics log. |
| Reset Endpoint Approvals | Forget which non-local servers you approved. |

All commands start with `BBA LocalLLM Bridge:` in the Command Palette. Clicking the status bar entry opens the diagnostics log.

## Privacy and security

- Your prompts, files, images and tool results go only to the servers you configured. Nothing else is contacted, and nothing is collected.
- Servers on this machine are used directly. Any other address, including one on your local network, needs a one-time approval; **Reset Endpoint Approvals** revokes them. Redirects are refused.
- Server addresses, API keys and the diagnostic tool filter can only be set in user settings, so opening a project cannot redirect your prompts or hide tools.
- The diagnostics log holds counts, sizes, timings and tool names only: never prompts, file contents, replies or tool arguments.
- Models can be steered by text they read (prompt injection). Keep VS Code's tool approvals on, especially for terminal commands.

Details: [SECURITY.md](SECURITY.md) and the [1.0.0 security audit](docs/SECURITY_AUDIT.md).

## Troubleshooting

### No models appear

1. Check the server is running: open `http://127.0.0.1:11434/api/tags` (Ollama), `http://127.0.0.1:1234/v1/models` (LM Studio) or `http://127.0.0.1:8080/v1/models` (llama.cpp) in a browser.
2. Run **Manage Models**: each server shows its status or the error it returned.
3. Run **Refresh Models**, then reopen the model picker.

### A model is in Manage Models but not in Chat or Agent mode

VS Code only offers tool-capable models in Agent mode. Run **Inspect Tool Support** to see why a model is not tool-capable. Use **Configure Chat Visibility** (Balanced or All chat models), or add the model to `ollama.toolCallingModels` / `lmStudio.toolCallingModels` / the server's `toolCallingModels`. Hidden models (**Manage Models**) never appear.

### "Model ... rejected a request that included tools"

The server refused a request with tool definitions. The extension shows this instead of quietly dropping the tools, which would turn Agent mode into plain chat. Pick a model that supports tools, update the server, or for llama.cpp start it with `--jinja`.

### The model forgets the task or ignores files in Agent mode

The context window is probably too small and the prompt is being cut. Check the status bar: near or over 90% means the window is full. Raise `ollama.contextLength`, load the model with more context in LM Studio, or start `llama-server` with a larger `-c`.

### The model repeats the same tool call or never finishes

Some models loop on tool calls with some servers' templates (for example `glm-4.6v-flash` in LM Studio). Stop the request and use another model; [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) lists models that pass.

### Replies are very slow

Check tokens per second in the status bar. A model that does not fit in GPU memory runs partly on the CPU and is much slower: use a smaller model or quantisation, or a smaller context. Reasoning models also take longer before their first output.

### Images are not accepted

The model must be a vision model, and the server must expose it: Ollama with a vision model, LM Studio with a vision model, or `llama-server` started with `--mmproj`. **Manage Models** shows `vision` for models that accept images.

### "Allow BBA LocalLLM Bridge to send prompts and code to ...?"

The server address is not on this machine. Approve it only if it is a server you control. Prefer `https` for anything beyond your local network.

### See what is being sent

Run **Show Diagnostics**. Each request logs its size, tools, context, token counts, speed and any error, without content. To test a single tool, set `diagnosticToolFilter` to for example `["read_file"]` in user settings, and clear it afterwards.

## FAQ

**Does it send my code anywhere?** Only to the model servers you configure. There is no telemetry, and servers off this machine need your approval.

**Does it run tools or commands itself?** No. VS Code runs tools after your approval; the extension passes the model's tool calls to VS Code.

**Can I use a server on another computer?** Yes: add it as a server or set the base URL, then approve it when asked. Use `https` if it is not on your own network.

**Which model should I start with?** A coding or tool-trained model of 8B or more, with 32k context. See [Choosing a model](#choosing-a-model).

**Why does my model show `~` in the status bar?** The server did not report token counts for that request, so the numbers are estimates.

## Development

1. `npm install`
2. Open this folder in VS Code and press `F5` to launch the Extension Development Host.

- `npm run check` compiles, lints and runs the unit tests (`src/test`, Node's built-in runner).
- `npm run e2e:fake` launches a real VS Code with the extension against scripted fake Ollama, LM Studio, llama.cpp and OpenAI-compatible servers: the agent loop and image input on each. No model needed; CI runs it on Linux, Windows and macOS.
- `npm run e2e` runs the same read, edit and run loop against a real local model. Defaults to `ollama::qwen2.5:3b`; set `E2E_MODEL` (for example `lmstudio::<model id>`, or `server:<server id>::<model id>` together with `E2E_SERVERS`, a JSON list of servers), `E2E_TASK=vision` to send an image instead, and `VSCODE_EXECUTABLE` to use an installed VS Code.
- `npm run package` builds a VSIX.

Architecture: [ARCHITECTURE.md](ARCHITECTURE.md). Releases are published by GitHub Actions with Marketplace Trusted Publishing when a version tag is pushed: [docs/RELEASING.md](docs/RELEASING.md).

The provider API is documented by VS Code: [Language Model Chat Provider API](https://code.visualstudio.com/api/extension-guides/ai/language-model-chat-provider).
