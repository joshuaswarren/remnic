---
"@remnic/core": patch
---

Preserve ledger append order in projected memory timelines when events share a timestamp and type. A bounded timeline still keeps the newest events and displays them in ledger order.

Do not treat missing or unsupported contradiction judge verdicts as real `needs-user` decisions. A malformed reply no longer replaces an existing verdict awaiting review, and a later scan can judge the pair again.

Stability: stable
