---
"@remnic/core": patch
---

Add unit tests for the recall query policy (recall-query-policy.ts): clampInstructionHeavyTokenCap floors at eight and rounds; classifyRecallPromptShape gates instruction-heavy at five weighted signals (line count, headings, bullets, long lines, path density, imperative density); outside a cron session or with the policy disabled the result is a verbatim full passthrough; cron standard queries collapse whitespace and truncate at the 120-char floor; conversation-recall skipping follows the auto/always/never mode with auto deferring to the prompt shape; instruction-heavy cron queries compact to a deduplicated lowercase token stream with filesystem paths stripped, identifiers kept whole, and an empty compaction falling back to the normalized prompt; the empty prompt answers an empty query. Tests only; no runtime behavior changes.

Stability: stable
