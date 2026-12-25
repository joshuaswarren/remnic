---
"@remnic/core": patch
---

Add unit tests for the provider-dispatched recall rerank (rerank-provider.ts, issue #3867, no prior direct test): an unknown provider returns the results untouched without calling a ranker; the lexical provider reorders in process and writes rank-normalized effectiveScore ((n-i)/n) while leaving raw score alone; the local provider speaks the numbered-candidate protocol (order is 1..n best-first, ids never reach the model) and forwards a system+user prompt plus an abort signal; a null client answer and a missing cloud url are fail-open noops; the candidate cap applies before ranking so over-cap candidates are never scored or promoted; cross-namespace same-path candidates keep distinct ids; an empty snippet falls back to the path. Tests only; no runtime behavior changes.

Stability: stable
