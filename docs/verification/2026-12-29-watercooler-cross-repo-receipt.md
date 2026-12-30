# Verification: live cross-repo watercooler receipt (G19)

Date: 2026-12-29 · Commit under test: `dada58eac3e9c0908aa44438886ced62e58ef69e`
Environment: node v24.24.0, pnpm 10.32.1, mode `local` (isolated staging server, ephemeral loopback port, generated token)

## Goal

G19: record a live cross-repo watercooler verification receipt. Done when a CI
log or artifact shows a live agent query that surfaced at least one
adjacent-repo discovery with p99 recall latency < 1 s, and the receipt is
committed to the repo.

## What ran

`pnpm run verify:watercooler-staging` (`scripts/verify-watercooler-staging.ts`),
three consecutive runs, each writing a full report JSON. The harness:

1. seeds three real git repos (`forge-api` home, `forge-web`, `forge-docs`)
   with one shared failure-retry memory and one unique-topic memory each via
   `POST /engram/v1/memories`;
2. reboots the staging server onto the seeded corpus and completes
   `startupSearchSync` (the boot shape standalone servers warm up in);
3. issues live recall round trips over HTTP: a control recall without the
   watercooler flag, then a cold recall with `watercooler: true` plus 5 warm
   repeats, each a distinct `sessionKey`;
4. verifies every reported discovery member against the reported namespace's
   browse endpoint and stored text.

The live agent query was `POST /engram/v1/recall` with
`watercooler: true`, query `"failing webhook deliveries under load"`.

## Evidence

Control (`no-flag-no-field`): the same recall without `watercooler: true`
carries no watercooler field — PASS in all 3 runs.

All 3 runs: `ok: true`, 1 verified pattern spanning 2 adjacent repos against
the home repo, 2/2 members verified:

- shared terms: backoff, exponential, fail, forge, ingest, pipeline,
  scheduler, webhook
- `forge-web` (project-origin-dd165e50, score 1.17): "forge-web shares the
  ingest pipeline contract: webhook deliveries that fail are retried by the
  scheduler using exponential backoff."
- `forge-docs` (project-origin-a6f6f231, score 0.58): "forge-docs records
  that the ingest pipeline retry scheduler applies exponential backoff to
  failed webhook delivery attempts."
- `adjacent-repo-discovery` — PASS: project-origin-a6f6f231 +
  project-origin-dd165e50 cross the home repo boundary (forge-api,
  project-origin-8df526f2)

Recall latency (ms), cold + 5 warm per run:

| run  | cold | warm p50 | max |
| ---- | ---- | -------- | --- |
| 1    | 116  | 111      | 128 |
| 2    | 158  | 111      | 123 |
| 3    | 147  | 118      | 146 |

Pooled over all 18 live watercooler recall round trips: min 100, median 114–116,
**p99 158 ms (nearest-rank; n=18 puts p99 at the max sample)**, max 158 ms —
against the 1000 ms budget. `latency-under-budget` PASS in every run.

## Done-criteria mapping

- Live agent query with adjacent-repo discovery: live `watercooler: true`
  recall surfaced a verified pattern spanning two adjacent repos in all 3 runs
  (artifact `runs[*].checks[adjacent-repo-discovery]`).
- p99 recall latency < 1 s: pooled p99 = 158 ms < 1000 ms
  (artifact `doneCriteria.p99RecallLatency`).
- Receipt committed: this file plus the machine artifact
  `2026-12-29-watercooler-cross-repo-receipt.json` in this directory.

Reproduce with `pnpm run verify:watercooler-staging` — the harness exits
nonzero on any failed check, so a CI step yields the same log gate.

## Sanitization note

`member.path` values in the committed artifact are rewritten to `~`-prefixed
placeholders; no operator home paths or bearer tokens are recorded (the
staging token is generated per run and never serialized).
