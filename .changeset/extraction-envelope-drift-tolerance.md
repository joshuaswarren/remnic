---
"@remnic/core": patch
---

Stability: stable

Tolerate envelope schema drift in local-LLM extraction replies: known envelope key aliases (`newFacts`, `extractedFacts`) rename to `facts`, a top-level array of category/content objects wraps as the facts array, and a bare category/content object wraps as a one-fact payload. Drifted replies that normalise to an empty result keep the unusable-reply fallback alive instead of returning an empty success; canonically-shaped replies are unchanged.
