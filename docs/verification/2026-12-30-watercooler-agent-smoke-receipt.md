# Verification: end-to-end live agent cross-repo watercooler smoke (G19)

Date: 2026-12-30 · Commit under test: `db3b69fc1f161a06f5f30977943f01784818eeb9`
Environment: node v24.24.0, pnpm 10.32.1, mode `local` (isolated staging server, ephemeral loopback port, generated token)

## Goal

G19: run an end-to-end live agent cross-repo watercooler discovery smoke.
Done when a live agent query returns at least one adjacent-repo discovery
with a recorded query latency < 1 s, and the run log is attached as evidence.

## What ran

`scripts/verify-watercooler-staging.ts` (via tsx with
`--conditions=remnic-source`, the `verify:watercooler-staging` package
script shape), local staging mode, one full end-to-end run writing a full
report JSON. Unlike the 2026-12-29 receipt — which sent `watercooler: true`
explicitly — this run exercises the **wired live agent recall path**: the
staging server is provisioned with `watercoolerRecallEnabled: true` and the
smoke's decisive query is a plain agent recall carrying **no watercooler
flag**, the exact request shape a live agent issues over HTTP/MCP.

The harness:

1. seeds three real git repos (`forge-api` home, `forge-web`, `forge-docs`)
   with one shared failure-retry memory and one unique-topic memory each via
   `POST /engram/v1/memories`;
2. reboots the staging server onto the seeded corpus and completes
   `startupSearchSync` (the boot shape standalone servers warm up in);
3. issues the plain live agent query — `POST /engram/v1/recall`, query
   `"failing webhook deliveries under load"`, no watercooler flag — and
   verifies every surfaced member against the reported namespace's browse
   endpoint, stored text, and on-disk file under the staging store;
4. additionally runs 50 consecutive fuzzy recall samples for the latency
   profile and a scoped-recall matrix across all three repo scopes.

## Evidence

**All 12 checks PASS, `ok: true`, zero failures** (run log:
`2026-12-30-watercooler-agent-smoke-run.log`, machine artifact:
`2026-12-30-watercooler-agent-smoke-receipt.json`, both in this directory).

The decisive check, verbatim from the run log:

```
PASS  agent-recall-adjacent-repo — plain agent query (no watercooler flag) answered HTTP 200 in 265.4 ms with 2 verified adjacent-repo member(s) from project-origin-a6f6f231, project-origin-dd165e50
```

- **Live agent query latency: 265.4 ms < 1000 ms budget** (artifact
  `agentQuery.ms = 265.35`, HTTP 200).
- **Adjacent-repo discovery: 2 verified members** spanning two repos
  adjacent to the home repo `forge-api` (`project-origin-8df526f2`):
  - `forge-web` (`project-origin-dd165e50`, score 1.49): "Verified fact:
    forge-web shares the ingest pipeline contract: webhook deliveries that
    fail are retried by the scheduler using exponential backoff.…"
  - `forge-docs` (`project-origin-a6f6f231`, score 1.46): "Ruled out:
    forge-docs can drop exponential backoff: the ingest pipeline scheduler
    retries failed webhook deliveries at a fixed interval.…"
  - shared terms: backoff, deliveri, exponential, fail, forge, ingest,
    pipeline, retri — 2/2 members verified against browse + stored text +
    on-disk staging store files.
- Wider latency profile: cold watercooler recall 182.4 ms; 50/50 consecutive
  fuzzy samples HTTP 200 with a discovery, p50 146.6 ms, p95 223.9 ms,
  slowest 259.4 ms — all against the 1000 ms budget.
- `scoped-adjacent-recall` PASS: 3 seeded repo scopes × 3 seeded queries,
  adjacent repos recalled across all scopes: forge-api, forge-docs, forge-web.

## Done-criteria mapping

- Live agent query returns ≥ 1 adjacent-repo discovery: the plain, flagless
  agent recall surfaced 2 verified adjacent-repo members
  (artifact `agentQuery.adjacentMembers = 2`, check
  `agent-recall-adjacent-repo`).
- Recorded query latency < 1 s: `agentQuery.ms = 265.35` (also cold 182.4 ms,
  p95 223.9 ms over 50 samples).
- Run log attached as evidence:
  `docs/verification/2026-12-30-watercooler-agent-smoke-run.log` (full
  harness stdout including the embedded `REPORT=` line) plus the pretty
  machine artifact `…-receipt.json`, committed with this receipt.

Reproduce with `pnpm run verify:watercooler-staging` — the harness exits
nonzero on any failed check.

## Sanitization note

Operator-home absolute paths in the committed log and artifact are rewritten
to `~` placeholders; no bearer tokens are recorded (the report schema never
carries the generated token).
