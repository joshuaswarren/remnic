---
"@remnic/core": minor
"@remnic/plugin-openclaw": minor
Stability: alpha
Flag: qmdDaemonSlowHybridHedgeEnabled
---

New opt-in `qmdDaemonSlowHybridHedgeEnabled` (default false). When a QMD daemon search whose plan uses models (vector, HyDE or rerank) is still running at the slow-query mark (10 s), the search cancels it, opens the congestion window, and answers with the lex-only plan instead of waiting up to `qmdDaemonTimeoutMs`. A caller abort still rejects without a fallback. It is for GPU hosts that other workloads share. On one such host, recalls queued behind the daemon for 44-56 s. Refs #3752.
