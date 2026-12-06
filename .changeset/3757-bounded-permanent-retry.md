---
"@remnic/core": patch
"@remnic/plugin-openclaw": patch
"@joshuaswarren/openclaw-engram": patch
---

Bound retries on permanently-failing extractions (issue #3757). A terminal, non-transient provider refusal — a status-bearing error such as 400/413/422, including local-LLM `local_llm_error` rejections — classified as `provider_retryable` and retried forever: the run layer never long-parks that class and the trigger drain early-returns it before its drop bound, so one poisoned window could loop `remnic-buffer-drain` indefinitely. The new `provider_permanent` failure class covers non-transient, non-auth refusals; 404/405/410 remain setup errors and status-less/network errors remain `provider_retryable`. After the new `extractionProviderPermanentMaxAttempts` cap (default 3) the run saves a dropped-chunk recovery copy under `state/dropped/` — never silently dropping when the copy cannot be written — marks the fingerprint processed, and clears retry state and the buffered window, so the item cannot loop forever. Live extraction behavior is unchanged below the cap.

Stability: stable
