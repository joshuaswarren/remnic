---
"@remnic/core": patch
---

Stability: stable

Keep the access-idempotency state snapshot cached while the state file's mtime, size, ctime and dev/ino are unchanged, so keyed observe stops re-reading and JSON.parsing the whole state file (~16 ms at 512 entries) on every request; a peer's write (including an atomic same-size same-mtime replacement) still re-reads. Also reuse the cached observe-replay fast path in access-service.
