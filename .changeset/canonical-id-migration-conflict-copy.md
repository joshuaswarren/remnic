---
"@remnic/core": patch
---

Stability: stable

Entity canonical-id migration no longer re-keys a sync/replication conflict copy (an entity id such as `person-x.sync-conflict-20260101-000000-ABCDEFG` or `person-x.from-host`) to a different entity's id based on the name stored in the copy. That split one entity into two and rewrote every reference to the wrong id. While the original entity exists, the copy is now left in place and reported for an operator, and once the operator deletes the copy its references move to the original.
