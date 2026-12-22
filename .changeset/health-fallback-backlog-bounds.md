---
"@remnic/core": patch
---

Daemon stability fixes. `/health` now serves QMD status and drain-claim totals from a 30 s stale-while-revalidate cache and reads the buffer backlog without the mutation lock, so repeat probes no longer wait on QMD or on slow buffer saves. Interactive recall reads local memory again when QMD fails after the parallel local read has timed out, instead of returning no results. With local matches in hand, a slow QMD search is dropped after `REMNIC_RECALL_QMD_HEDGE_MS` (700 ms), so a raised QMD budget no longer costs the whole response. Buffered, not-yet-extracted text is capped across all sessions at one eighth of the V8 heap limit (in characters); over the cap new captures are refused as retryable and nothing buffered is dropped.

Stability: stable
