---
"@remnic/core": patch
Stability: stable
---

A QMD daemon search whose model-backed plan (vector, HyDE or rerank) is still running at the slow-query mark (10 s) is now cancelled there, and the search answers with the lex-only plan instead. Before, such a call held its recall until the daemon timeout (60 s by default, 120 s on some installs), while only later searches degraded. A caller abort still rejects as before, and the congestion window still opens. Refs #3752.
