---
"@remnic/core": patch
---

Stability: stable

Defer entity canonical-id migration re-runs while the store fingerprint is unstable under sustained writes (issue #3713): after the migration completes, a trigger whose stability read disagrees with its start read returns immediately instead of re-contending the migration file lock for up to 300 s per attempt. The reconcile marker survives until a settled trigger serves the pass; stable fingerprints reconcile immediately and the unchanged-fingerprint short-circuit is untouched.
