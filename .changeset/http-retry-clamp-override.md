---
"@remnic/core": patch
Stability: stable
---

The shared connector retry loop now caps a vendor `retryAfterMs` override at `maxRetryDelayMs`, the same cap the `Retry-After` header already had. A body field that asked for an hour-long wait no longer stalls a sync for that hour. A negative override waits 0 ms, and a `NaN` or infinite override falls back to the header and then to exponential backoff instead of reaching the timer as-is.
