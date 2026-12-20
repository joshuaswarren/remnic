# Session-history backfill

When a host starts using Remnic mid-life, its earlier conversations still live
in local session logs that Remnic has never seen. `remnic backfill` replays
those logs into Remnic's memory and scores, before and after, whether recall
over a multilingual question set actually improved.

## Supported session sources

| Source | Where it reads from |
|--------|---------------------|
| Hermes | `~/.hermes/state.db` (sessions + messages tables), `~/.hermes/sessions/*.jsonl`, and `~/.hermes/profiles/<name>/` equivalents |
| OpenClaw | `~/.openclaw/agents/<agent>/sessions/<session>.jsonl` |
| Claude Code | `~/.claude/projects/<project>/<session>.jsonl` |
| Codex CLI | `~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-<uuid>.jsonl` |

Only human turns (`user` / `assistant` text) are replayed — tool calls, tool
results, thinking blocks, compaction markers, and system prompts are skipped.
Hermes `cron`, `subagent`, `delegate`, and `batch` sessions are skipped by
default; pass `--include-system-sources` to include them.

## Preview, import, and resume

```bash
remnic backfill --dry-run              # show what would be imported; changes nothing
remnic backfill                         # replay the planned sessions into memory
remnic backfill --source claude --limit 2
remnic backfill --source hermes,codex --dir /path/to/logs --json
```

- `--source <id>` limits to one source (`hermes`, `openclaw`, `claude`,
  `codex`); repeat the flag or comma-separate to pick several (default: all).
- `--dir <path>` scans an explicit directory instead of the host defaults.
- `--limit <n>` imports at most `n` sessions this run; run again to continue.
- `--since <date>` / `--until <date>` bound the replay by session start date.
  Use `--until` with the date you switched to this Remnic store: sessions it
  already saw live are kept out of the replay.
- `--include-live-sessions` overrides the `seen-live` skip (below). Use it when
  replaying a copied log via `--dir` or a store where live ingestion was not
  running — the watermark assumes coverage that may not exist.
- `--dry-run` prints the plan and writes neither memory nor state.

`remnic backfill status [--dir <path>] [--json]` reports what the backfill
knows: sessions imported per source, turns sent, the first-import watermark,
and what a new run would still replay.

### Safety

- **Read-only logs.** Session files and Hermes's `state.db` are opened
  read-only and never modified.
- **No double imports.** State lives at
  `<memoryDir>/state/backfill/state.json` and records the imported session ids
  plus a 16-character fingerprint of every turn already sent (never the text).
  A turn seen again — a re-run, or a copied turn inside a `/branch` — is
  skipped.
- **Resumable.** A session counts as imported only after the ingest call
  resolves; state is saved after each session, so an interrupted run continues
  where it stopped. Each turn also carries its fingerprint into bulk ingestion,
  so if a run dies between a successful ingest and the state write, the retry's
  re-sent turns are deduplicated by the extraction fingerprint instead of being
  extracted twice.
- **Where turn text goes.** Replayed turns enter your Remnic memory store
  through the same bulk-import ingest path used by `remnic import`, which runs
  the configured extraction model. If extraction is configured to use a remote
  provider (or a remote fallback), conversation text is sent to that provider —
  check your provider configuration before importing.
- **`--json` output contains turn text.** The `--json` plan (and `--dry-run
  --json`) prints each planned turn's text to stdout; treat captured or shared
  output as transcript data.
- **Secrets stay out of state.** The backfill state file records session ids
  and 16-character turn fingerprints only — never turn text.
- **Live sessions are never sent twice.** The first import records when it
  started (`firstImportAt`). Sessions that began after that ran with Remnic
  already active — the live ingest lane saw them — so later runs skip them as
  `seen-live` instead of replaying duplicates.
- **One state writer at a time.** `state.json` is a whole-file document, so a
  second mutator would silently drop the first's imported-session marks and
  re-send history next run. An import holds
  `<memoryDir>/state/backfill/run.lock` for the whole load–plan–replay–persist
  sequence and `check --baseline` holds it for its write; a second mutator is
  refused, never queued. A lock left by a crashed run is reclaimed once its
  recorded pid is gone — stop a stuck run rather than deleting the lock by
  hand.

## Recall check (before/after delta)

Write a question set in any language — a JSON array of `{question, answer}`
entries (an optional `language` is inferred from the script when omitted):

```json
[
  { "question": "Which editor do I use for coding?", "answer": "Neovim" },
  { "question": "Какие ответы я предпочитаю?", "answer": "короткие" },
  { "question": "我喜欢用什么写数据分析脚本？", "answer": "Python" }
]
```

Record the baseline **before** importing, then score again **after**:

```bash
remnic backfill check --questions ./backfill-questions.json --baseline
remnic backfill
remnic backfill check --questions ./backfill-questions.json
```

The second run prints the before → after hit count, the rate change, and a
per-language breakdown, for example:

```
backfill check: recall 2/12 → 11/12 (+9 hits, +75 pts) over 12 question(s) [a1b2c3d4e5f60718]
  en: 2/6 → 6/6
  ru: 0/3 → 2/3
  zh: 0/3 → 3/3
```

`--json` returns the same report as structured data
(`{questionsHash, baseline, current, delta}`). Without `--baseline` the check
still scores the current recall and tells you how to record a baseline.

Answers match after Unicode NFKC normalization, case folding, and
whitespace-tolerant comparison, so `6am` matches `6 am` and Cyrillic/CJK
answers match regardless of case.
