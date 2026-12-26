---
"@remnic/core": patch
---

Cache parsed+validated trust-zone records per file signature. `searchTrustZoneRecords` and `listTrustZoneRecords` used to read, `JSON.parse`, and validate every record file on every call — a recall firing the trust-zone section paid the whole store's parse cost each time. The zone walk now uses `listJsonFileStats` and reuses the cached outcome whenever the census signature `dev:ino:size:mtime:ctime` is unchanged (record files are create-immutable, so an unchanged signature is the same bytes). Changed files are re-read on their next walk; deleted files drop out of the listing. Matched ABBA benchmark in `packages/remnic-core/scripts/bench-trust-zone-reads.ts`.

Stability: stable
