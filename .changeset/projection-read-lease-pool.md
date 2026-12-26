---
"@remnic/core": patch
---

Stability: stable

Pool readonly projection connections per file signature. Timeline, state, browse, entity-mention, native-knowledge and review-queue reads used to pay a fresh native open + BEGIN + two `PRAGMA table_info` scans + close on every call; they now lease a pooled readonly handle (COMMIT on release, BEGIN on re-lease, schema state memoized per handle and invalidated on `PRAGMA schema_version` moves, file signature `ino:size:mtime:ctime` drops stale handles on rebuild). Long-lived readers still take dedicated connections so a held handle is never leased twice. Matched ABBA benchmark in `packages/remnic-core/scripts/bench-projection-reads.ts`.
