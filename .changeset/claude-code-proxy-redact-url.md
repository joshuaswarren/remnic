---
"@remnic/plugin-claude-code": patch
Stability: stable
---

The stdio MCP proxy's config-error path no longer echoes a malformed `REMNIC_PLUGIN_DAEMON_URL` verbatim to stderr. A URL that fails `new URL()` can carry credentials in userinfo or a token in the path/query, and Claude Code surfaces plugin stderr into transcripts and logs; the message now goes through the same `redactUrl` the Devin and Antigravity proxies use (scheme + `<unparseable>`), so raw input can never reach stderr or a JSON-RPC error envelope.
