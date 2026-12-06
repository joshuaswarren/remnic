---
"@remnic/core": patch
---

Send the JSON response contract on gateway consolidation routes. The gateway path for memory, profile, and identity consolidation previously omitted the response schema that the local and direct paths send, so a gateway answering with incompatible JSON failed parsing and a gateway-only server logged a misleading missing-direct-key warning. Structured fallback failures now log their failure reason, error class, and attempted model.

Stability: stable
