---
"@remnic/core": minor
---

Stability: alpha

Open-question lifecycle. New `questionLifecycle` config (default off) keeps the open-question set bounded: a question a newly persisted fact answers is marked resolved, and stale, overflow and near-duplicate questions move to `questions/archive/` instead of piling up in `questions/`. Recall and `memory_questions` surface only the top `surfaceLimit` distinct open questions. `remnic questions-sweep` applies the same rules by hand, with `--dry-run`, so an existing backlog can be moved to cold history first. Nothing is deleted.
