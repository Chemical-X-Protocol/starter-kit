### Changed (#4505)

- MCP stdio servers now run tool calls in a long-lived IPC worker (`cli/mcp/hot-worker.js`, `cli/mcp/hot-worker-client.js`, `cli/mcp/hot-worker-entry.js`) that restarts automatically (debounced, draining in-flight calls) when `cli/` sources or `package.json` change, keeping calls warm without `/mcp` reconnects (#4505).
- Broken code on disk refuses mutating calls and serves read-only calls from the previous live worker under a single top `WARNING:` banner without respawning on repeated reads at the same broken fingerprint; worker spawn failures fall back to the one-shot fresh runner under a single top notice.
- Removed the duplicate `stale chemx MCP server` footer line from `cli/mcp/tool-call.js`, updated `chemx root:` footers and `serverInfo.version` to report the active worker's `v<version>+cli.<fingerprint>`, and updated `cli/mcp/help.js`, `docs/reference.md`, and `README.md` with editor-neutral reload wording.
