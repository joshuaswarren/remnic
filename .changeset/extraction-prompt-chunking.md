---
"@remnic/core": patch
Stability: stable
---

Split a claim's turn list across sequential extraction calls when it exceeds the per-call prompt budget (`extractionPromptMaxChars`, default 5000 chars). Every turn is kept — each goes to exactly one call — and partial results merge into one extraction result. A failed chunk keeps the single-call failure surface so the claim stays retryable. Set the budget to 0 to disable chunking.
