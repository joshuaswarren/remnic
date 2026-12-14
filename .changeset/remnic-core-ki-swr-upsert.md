---
"@remnic/core": patch
---

Same-manager entity mutations now patch the written entity's scored row into
the knowledge-index cache (re-scored, re-stamped at the post-bump revision)
instead of invalidating it, so a recall on the writing manager sees the new
entity immediately as a TTL-fresh cache hit instead of forcing a synchronous
full-corpus rebuild (the post-#3817 jarvis-ml CPU pattern). Cold caches,
secure-store key changes, and the corpus-wide migration/merge paths keep the
hard invalidation (#3530).

Stability: stable
