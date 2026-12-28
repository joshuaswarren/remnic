---
"@remnic/core": minor
"@remnic/cli": minor
---

Session-history backfill & before/after recall-delta scorer (#15269, Workbook #191).

`remnic backfill` replays past session logs from Hermes (`state.db` sessions + messages, and session JSONL), OpenClaw agent sessions, Claude Code transcripts, and Codex CLI rollouts into Remnic through the existing bulk-import ingest path. `--dry-run` prints the plan without touching memory or state; `--limit` bounds a run and state at `<memoryDir>/state/backfill/state.json` makes it resumable; each turn's 16-char fingerprint is recorded (never the text) so re-runs and repeated turns are never double-imported. Sessions count as imported only after the ingest call resolves.

`remnic backfill check --questions <file>` scores recall over a multilingual `[{question, answer, language?}]` set, records a `--baseline` before importing, and reports the before/after hit count, rate, and per-language delta afterwards.

Stability: stable
