---
"@remnic/core": minor
"@remnic/plugin-openclaw": minor
"@joshuaswarren/openclaw-engram": minor
---

Add an opt-in dedicated extraction lane for the local LLM. With `localLlmExtractionLaneEnabled` (default false) the `extraction` operation runs on its own client and its own concurrency permits (`localLlmExtractionMaxConcurrency`, default 2), and can be pointed at its own endpoint or model name (`localLlmExtractionUrl`, `localLlmExtractionModel`). A long or oversized summary or consolidation request, or a rate-limited shared route, no longer holds extraction back or hands it the same 429. With the flag off nothing changes.

Stability: alpha
Flag: localLlmExtractionLaneEnabled
