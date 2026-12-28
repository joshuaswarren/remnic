---
"@remnic/core": patch
"@remnic/plugin-openclaw": patch
"@joshuaswarren/openclaw-engram": patch
---

Bound retries on permanently-failing extractions (issue #3757). A thrown, status-bearing 400/413/422 input refusal classified as `provider_retryable` and retried forever: the run layer never long-parks that class and the trigger drain early-returns it before its drop bound, so one poisoned window could loop `remnic-buffer-drain` indefinitely. The new `provider_permanent` failure class covers these terminal refusals on every extraction path: thrown status-bearing errors, status-bearing local-LLM HTTP rejections, and gateway `http_error` fallbacks carrying a refusal status. 404/405/410 and other terminal non-refusal statuses remain setup errors, status-less/network errors remain `provider_retryable`, and a statusless unusable local reply stays `parse_empty`. After the new `extractionProviderPermanentMaxAttempts` cap (default 3) the run saves a dropped-chunk recovery copy under `state/dropped/` — never silently dropping when the copy cannot be written — marks the fingerprint processed, and clears retry state and the buffered window, so the item cannot loop forever. Live extraction behavior is unchanged below the cap.

Stability: stable
