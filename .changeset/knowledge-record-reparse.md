---
"@remnic/core": patch
---

Fix `memory_store` rejecting knowledge-record writes over HTTP with "know_fact and know_fail are reserved tags". The access boundary re-validates the transport-parsed envelope; the folded record (`"Verified fact: ..."` / `"Ruled out: ..."` content carrying the reserved tag, with `knowledge`/`evidence` already composed away) read as a bare reserved tag and failed the guard with HTTP 400. A complete composed record — both labelled values non-empty — now re-parses as the same record. A bare reserved tag, an explicit `knowledge` conflicting with the reserved tag, a folded record with an empty claim or evidence value, or a raw knowledge write whose claim is only whitespace is still refused.

Stability: stable
