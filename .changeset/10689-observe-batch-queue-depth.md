---
"@joshuaswarren/openclaw-engram": patch
"@remnic/core": patch
"@remnic/plugin-agy": patch
"@remnic/plugin-claude-code": patch
"@remnic/plugin-codex": patch
"@remnic/plugin-devin": patch
"@remnic/plugin-openclaw": patch
---

Bound the extraction task FIFO: new `extractionQueueMaxDepth` config (default 256) refuses non-front enqueues past the cap so a stalled LLM drain can no longer grow the queue (and its retained turn payloads) without bound. The observe hook now posts transcript deltas in byte-bounded batches under the 128 KiB server body limit, advancing its cursor after every accepted batch instead of re-sending one monotonically growing poison payload after an HTTP 413. And `runCommandWithTimeout` now bounds captured subprocess output: stderr keeps a 1 MiB diagnostic tail, while stdout overflow past 8 MiB kills the child and rejects explicitly so a truncated JSON stream can never reach `JSON.parse`. Fixes #10689.

Stability: stable
