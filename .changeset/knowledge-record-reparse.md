---
"@remnic/core": patch
---

Fix `memory_store` rejecting knowledge-record writes over HTTP with "know_fact and know_fail are reserved tags". The access boundary re-validates the transport-parsed envelope; the folded record (`"Verified fact: ..."` / `"Ruled out: ..."` content carrying the reserved tag, with `knowledge`/`evidence` already composed away) read as a bare reserved tag and failed the guard with HTTP 400. A complete composed record now re-parses as the same record, while a bare reserved tag on unverified content is still refused.

Stability: stable
