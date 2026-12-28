---
"@remnic/core": patch
---

`memory_feedback` now refuses a missing or unlisted `vote` at the operation boundary with a named input error, matching its advertised required enum of `["up","down"]`. Previously anything other than `"down"` — including an absent or mistyped value — was silently recorded as an `"up"` vote.

Stability: stable
