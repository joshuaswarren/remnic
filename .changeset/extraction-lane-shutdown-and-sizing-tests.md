---
"@remnic/core": patch
---

Test that shutdown aborts a request on the dedicated extraction lane and that the extractor sizes its prompt for the lane's model, and document that the lane sends the shared API key and headers to its own URL. Tests and docs only; no runtime behavior changes.

Stability: stable
