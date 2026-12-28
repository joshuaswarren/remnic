---
"@remnic/core": minor
---

`memory_store` and `suggestion_submit` accept `knowledge: "know_fact" | "know_fail"` with required `evidence` (issue #3944). A ruled-out claim is stored and recalled as "Ruled out: ...", a confirmed one as "Verified fact: ...", each with its evidence, and semantic merge never folds another fact into either. Requests without the new fields are unchanged, except that `know_fact` and `know_fail` are now reserved tags.

Stability: stable
