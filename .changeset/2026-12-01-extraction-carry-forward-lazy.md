---
"@remnic/core": patch
Stability: stable
---

Extraction claims stop listing the whole entity store when no prompt path reads it: `ExtractionEngine.extract` accepts the carry-forward as a ready list or a lazily-resolved thunk, memoized per call, and `extractChunkedExtraction` keeps it lazy across chunks (names found in earlier chunks join the resolved snapshot without extra listings). Local-first deployments, whose extraction calls all take the local path and never read the list, no longer pay a full entity-directory walk per claim. The gateway/direct prompt paths now cap the KNOWN ENTITIES block at 2,000 characters, keeping conversation-mentioned names first under a hyphen/space/case-folded match, so mature stores (thousands of entities) produce bounded fallback prompts instead of context-overflowing ones.
