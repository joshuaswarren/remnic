---
"@remnic/core": patch
---

Stability: stable

Pool readonly projection connections per file signature. Timeline, state, browse, entity-mention, native-knowledge and review-queue reads used to pay a fresh native open + BEGIN + two `PRAGMA table_info` scans + close on every call; they now lease a pooled readonly handle (COMMIT on release, BEGIN on re-lease, schema state memoized per handle and invalidated on `PRAGMA schema_version` moves, file signature `ino:size:mtime:ctime` drops stale handles on rebuild). Idle handles close after a bounded lifetime, and a page-size-changing publish drains them before it switches the live file out of WAL mode — an idle open connection would otherwise pin the journal mode and lose every publish try (#4197). Long-lived readers still take dedicated connections so a held handle is never leased twice. Matched ABBA benchmark in `packages/remnic-core/scripts/bench-projection-reads.ts`.
