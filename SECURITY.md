# Security policy

## Reporting a vulnerability

Please report security problems privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability**. Do not open a public issue for them. You should get a reply within a week.

## Supported versions

Only the latest release on the Visual Studio Marketplace gets security fixes.

## What the extension does with your data

- Prompts, attached files, images and tool results are sent only to the servers you configure: Ollama, LM Studio and the servers in `bbaLocalLlmBridge.servers`. Nothing is sent anywhere else, and there is no telemetry.
- Servers on this machine (`localhost`, `127.x`, `::1`) are used directly. Any other address needs your one-time approval before anything is sent. Redirects are refused, so a server cannot forward a request elsewhere.
- Endpoints, API keys and the diagnostic tool filter can only be set in user settings, never by a workspace. API keys are stored in VS Code secret storage.
- The extension never runs tools. It passes the model's tool calls to VS Code, which validates them and asks for your approval.
- The diagnostics log records counts, sizes, timings and tool names only: never prompts, file contents, replies, tool arguments or keys.

The full review is in [docs/SECURITY_AUDIT.md](docs/SECURITY_AUDIT.md).
