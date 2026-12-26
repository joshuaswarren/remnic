---
"@remnic/core": patch
---

Prepared-statement reuse and batched commits on the LCM ingest/compaction write path. `LcmArchive` now compiles its message, FTS and message-part inserts once per archive instance instead of once per appended message — a 10k-message ingest previously ran ~20k `prepare()` calls inside its transaction. A single `appendMessage` also commits the message + FTS row + parts in one transaction instead of three autocommit writes (a savepoint inside `appendMessages`, so batch semantics are unchanged). `LcmDag` similarly reuses its summary-node insert, summaries-FTS insert and `setParent` update statements across a compaction pass. Prepare counts are pinned in `lcm-append-prepared.test.ts`; matched microbenchmark in `scripts/bench-lcm-append.ts`.

Stability: stable
