---
"@remnic/core": patch
Stability: alpha
---

perf(core): memoize native-knowledge glob compilation

`compileGlobs` recompiled every configured glob family (exclude, handoff,
daily-summary, automation, workspace-doc, shared-safe, vault include/exclude)
on every sync pass — five to seven `RegExp` builds per resolve call, plus one
`sharedSafeGlobs` compile per indexed file inside the openclaw sync loop.
Config glob arrays are stable instances across passes, so a per-array WeakMap
memo turns repeat compiles into map hits; a changed pattern list is a new
array and recompiles by construction.

Matched ABBA microbenchmark (400 files, 7 families, A/B/A/B interleaved,
median of 12): 21–26 ms per pass baseline vs ~1.1 ms memoized, a 21–24×
reduction in glob-layer work per sync/recall pass. Parity asserted in the
benchmark itself: both variants classify the identical 400/400 matches.
