---
"@remnic/core": patch
---

Stability: stable

Entity canonical-id migration no longer re-keys a sync/replication conflict copy (a dotted entity id such as `person-x.sync-conflict-...` or `person-x.from-host`) to a different entity's id based on the name stored in the copy. When the original entity still exists and the copy's name would map elsewhere, the pair is parked in `blocked` for an operator instead of being renamed, which previously split one entity into two and rewrote every reference to the wrong id.
