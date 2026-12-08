---
"@remnic/core": patch
Stability: stable
---

Recall no longer waits on a full corpus scan to pick the cross-script plan: `dominantCorpusLanguage` now answers from its per-storage cache immediately, and when the cached corpus-scan version is stale (or absent) it starts one single-flight background refresh per storage directory instead of blocking the recall — a stale entry serves the previous language and a cold cache skips the cross-script plan exactly like an unknown language, while the sample itself reads only the newest 500 memories through the storage's windowed read when available. Slow qmd phases now say which await held them: when the whole phase takes 5 s or more, one `recall qmd-phase waits [<trace id>]` line logs the milliseconds spent waiting on the query-aware prefilter, the cross-script plan, the QMD probe, the QMD fetch, and the specialized agents, matchable to the recall by the same trace id as the `recall timings` line.
