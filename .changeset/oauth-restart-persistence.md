---
"@remnic/core": patch
"@remnic/server": patch
---

Stability: stable

Keep Claude OAuth connections alive across standalone daemon restarts: OAuth refresh tokens are now issued, rotated, and persisted in the connector token store; MCP session client metadata is durable; the listener binds before slow search initialization; and startup/token-store unavailability returns retryable 503 responses instead of credential-dropping 401s.
