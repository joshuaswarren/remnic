---
"@remnic/core": minor
---

Stability: stable

`questionLifecycle` graduates to default-ON (issue #3847): the open-question sweep and capped surfacing now run by default; set `questionLifecycle: { enabled: false }` to opt out. The registry entry in `scripts/flag-graduation.json` is deleted in the same diff per the graduation contract.

Two correctness fixes land with the flip:

- `sweepQuestions` now moves files to `questions/archive/` through the store's `archiveQuestion` hook instead of raw `readFile`/`writeFile`/`unlink`. On encrypted stores the old path copied ciphertext whose path-bound AAD still referenced the source path, leaving every archived question permanently undecryptable; `StorageManager.archiveQuestion` decrypts under the source-path AAD and re-encrypts under the archive-path AAD.
- `planQuestionLifecycle` now passes `maxOpen` into `collapseDuplicates` as a keep limit, so questions beyond the cap are never tokenized or Jaccard-compared — planning is O(open × maxOpen) instead of quadratic over the full backlog. Questions the bounded planner never examines retire as `overflow` rather than `duplicate`.
