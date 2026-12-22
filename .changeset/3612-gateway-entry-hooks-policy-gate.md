---
"@joshuaswarren/openclaw-engram": patch
---

Gateway entry gates the file-backed hooks policy (#3612/#3613): `readPluginHooksPolicy` now consults openclaw.json only when `api.config` resolves no Remnic plugin entry — the same gate `register()`'s config path already uses. A gateway-managed entry can no longer be shadowed by a locally-authored `hooks.allowPromptInjection` from a file the gateway may not even have loaded; the file fallback still applies for gateways that pass no plugin entry at all.

Stability: stable
