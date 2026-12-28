---
"@remnic/core": patch
---

Jarvis-ml `remnic-llm-proxy` gives extraction-family ops (`X-Remnic-Operation` prefix `extraction`; `PRIORITY_OPERATIONS` env to override) first claim on freed extraction-pool slots: ordinary callers hold back while a priority caller is queued. `/health` exposes the queued count as `priority_queued`. Deploy-only proxy script lives under `scripts/deploy/jarvis-ml/`.

Stability: stable
