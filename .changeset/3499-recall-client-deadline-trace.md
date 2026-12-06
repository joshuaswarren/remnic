---
"@remnic/core": patch
Stability: stable
---

`engram.recall` now accepts the client's own `deadlineMs` and `traceId` on the tool surface. `deadlineMs` was already honored by `recallRequestSchema` and the #3514 outer-deadline clamp, but the MCP tool schema never advertised the property so a caller with a tighter budget than `recallOuterTimeoutMs` could not express it; a client that sends it gets a degraded recall inside what remains instead of an answer it can no longer use. `traceId` (1–128 chars, `[\w:.-]+`) replaces the derived snapshot `traceId` for that recall — the response echoes it and the `recall timings` log line is tagged `[<traceId>]`, so a call that times out client-side can be matched to daemon logs by ID instead of timestamp proximity. `traceId` is per-call correlation metadata and is excluded from the work-identity fingerprint, so identical recalls carrying different IDs still coalesce. Refs #3499.
