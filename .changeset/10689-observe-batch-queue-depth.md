---
"@joshuaswarren/openclaw-engram": patch
"@remnic/core": patch
"@remnic/plugin-agy": patch
"@remnic/plugin-claude-code": patch
"@remnic/plugin-codex": patch
"@remnic/plugin-devin": patch
"@remnic/plugin-openclaw": patch
---

Bound the extraction task FIFO for non-front enqueues: new `extractionQueueMaxDepth` config (default 256) refuses non-front enqueues past the cap so a stalled LLM drain can no longer grow ordinary queued work (and its retained turn payloads) without bound — front tasks still admit unconditionally — and a refused task no longer retains its dedupe fingerprint, so the shed extraction stays retryable once capacity returns — though the observer has already advanced its footprint cursor, so the retry needs a new observer trigger (a changed footprint), not another heartbeat over the same one. The post-tool observe worker now posts transcript deltas in byte-bounded batches measured on the exact serialized request (namespace included), advances its cursor after every accepted batch and after deliberately skipped messages, attempts a message above the batch target in its own request and learns the daemon's effective body limit from 413 responses (or honors a pinned REMNIC_OBSERVE_SERVER_MAX_BODY_BYTES) — and sends each post on its own connection so a socket the daemon had to close after answering a 413 mid-body can never carry the next batch, with the daemon marking such early answers `Connection: close` so other keep-alive clients retire them too, retries a rate-limited drain from its checkpoint via a detached worker that waits the server-declared retryAfterMs capped at five minutes — the configured fallback applies only when that hint is missing or invalid outside the lock, and, once the transcript is parsed, bounds the batch drain itself with a single budget plus lock-ownership checks, so a long drain renews its lock's mtime and refuses to checkpoint once a rival worker holds the lock — a lock the stale reaper removed and no worker retook still reads as owned (lock acquisition and parsing sit outside that budget). The session-end final flush is unchanged: it still sends the tail in one request and retains its cursor on a 413. And `runCommandWithTimeout` now bounds captured subprocess output: stderr keeps a 1,048,576-character diagnostic tail, while stdout overflow past 8 MiB kills the child and rejects explicitly so a truncated JSON stream can never reach `JSON.parse`. Fixes #10689.

Stability: stable
