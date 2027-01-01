# Runbook: verifying live cross-repo watercooler discovery (G19)

This runbook verifies that live cross-repo watercooler discovery surfaces verified adjacent-repo records and stays under the 1,000 ms latency budget.

Related references:

- [Watercooler HTTP API contract](../api.md#watercooler)
- [Staging CI workflow](../../.github/workflows/ci-staging.yml)
- [Current smoke receipt (2027-01-01, JSON)](./2027-01-01-watercooler-agent-smoke-receipt.json)
- [Current p95 staging run log (2027-01-01)](./2027-01-01-watercooler-p95-staging-run.log)
- [Original smoke receipt (2026-12-30)](./2026-12-30-watercooler-agent-smoke-receipt.md)

## Prerequisites

- Node.js 22.13.0 or newer and `pnpm` 10.x (pinned in root `package.json`).
- Dependencies installed from the repository root (`pnpm install --frozen-lockfile`).
- No external API key or running Remnic daemon is required for local staging mode. The smoke harness provisions an isolated staging server with the embedded Orama backend on an ephemeral loopback port.

## 1. Execute the smoke script (local staging mode)

Run the live cross-repo watercooler smoke script from the repository root to print a JSON receipt to stdout (progress logs go to stderr) and optionally write the full staging report:

```bash
mkdir -p docs/verification
./scripts/live-cross-repo-watercooler.sh --report docs/verification/g19-fuzzy-recall-latency.json
```

You can also invoke the underlying TypeScript harness directly:

```bash
pnpm run verify:watercooler-staging --report docs/verification/g19-fuzzy-recall-latency.json
```

If you invoke the script through `npm`, include `--` before harness flags:

```bash
npm run verify:watercooler-staging -- --report docs/verification/g19-fuzzy-recall-latency.json
```

What local mode runs:

1. Provisions an isolated memory directory, generated bearer token, ephemeral loopback HTTP server, `namespacesEnabled: true`, `namespaceCatalogEnabled: true`, and `watercoolerRecallEnabled: true`.
2. Creates three real local git repositories with distinct origins (`forge-api` as the home repo, `forge-web` seeded with a `know_fact` breakthrough, and `forge-docs` seeded with a `know_fail` dead end) and writes one shared failure-retry memory plus one unique-topic memory per repo through `POST /engram/v1/memories`.
3. Reboots the staging server onto the seeded corpus with explicit `namespacePolicies` for the resolved project namespaces and completes `startupSearchSync`.
4. Issues a plain live agent recall (`POST /engram/v1/recall` with query `"failing webhook deliveries under load"` and **no** `watercooler` flag) to verify the wired `watercoolerRecallEnabled` path.
5. Runs one cold `watercooler: true` recall, 100 consecutive randomized fuzzy recalls for the nearest-rank p95 latency profile, and a scoped-recall matrix across all seeded repo scopes and 3 seeded fuzzy queries.
6. Verifies every surfaced member against its namespace's browse endpoint (`GET /engram/v1/memories`), full memory fetch (`GET /engram/v1/memories/:id`), at least 3 shared terms in the stored text, and on-disk file existence under the staged store.

Useful optional flags:

| Flag | Default | Purpose |
| --- | --- | --- |
| `--report <path>` | unset | Write pretty-printed `WatercoolerStagingReport` JSON to `<path>` (parent directories created automatically). |
| `--repos <n>` | `3` | Number of local seed git repos (integer `>= 3`). |
| `--budget-ms <ms>` / `--latency-budget-ms <ms>` | `1000` | Per-query and percentile latency budget in milliseconds. |
| `--query <text>` | `"failing webhook deliveries under load"` | Override the probe query and repeat it across the 100 latency samples. The plain agent query still must return both knowledge kinds. Only the local `adjacent-knowledge-records` check, which binds labels to the default fixture, is skipped. |
| `--keep` | `false` | Retain the temporary staging directory on disk for post-run inspection. |

## 2. Run the p95 latency gate

Recompute nearest-rank p95 directly from the raw samples recorded in the JSON report (matching the `staging-watercooler-latency-gate` job in `.github/workflows/ci-staging.yml`):

```bash
node scripts/check-watercooler-latency.mjs docs/verification/g19-fuzzy-recall-latency.json
```

Expected passing output shape:

```text
watercooler staging gate: PASS - live agent query <ms> ms (<n> adjacent repo member(s)), p95 <ms> ms over 100 samples (limit 1000 ms, minimum 100 samples)
```

Gate thresholds (the gate also validates the live agent smoke — it fails when the plain agent query missed HTTP 200 with verified adjacent-repo records inside 1,000 ms, when no verified discovery or scoped recall passed, or when the report is marked failed):

- **Clean target:** `p95 <= 900 ms` and agent query `<= 900 ms` (exits `0`, no warnings).
- **Warning band:** `900 ms < latency < 1000 ms` (exits `0` with a `::warning::` line).
- **Failure:** p95 at or above 1,000 ms, fewer than 100 usable samples, any sample that failed or found nothing (the gate counts every sample), non-consecutive sample indexes, a failed live agent smoke, or a missing/malformed report (exits `1`).

## 3. Verification checklist

Confirm every item before treating a run as passed:

### Execution and exit status

- [ ] `pnpm run verify:watercooler-staging --report <path>` exited `0`.
- [ ] Final summary line prints `watercooler staging: PASS` and the JSON report has `"ok": true` and `"failures": []`.
- [ ] All 13 local checks report `PASS`: `staging-provisioned`, `seeded-repos-stored`, `distinct-project-namespaces`, `server-restarted-on-corpus`, `search-index-warmed`, `watercooler-recall-ok`, `fuzzy-p50-p95-under-budget`, `agent-recall-adjacent-repo`, `agent-recall-breakthrough-dead-end`, `scoped-adjacent-recall`, `adjacent-repo-discovery`, `adjacent-knowledge-records`, and `discovery-verified`.

### Adjacent-repo records

- [ ] `agent-recall-adjacent-repo` reports `PASS`: the plain flagless agent query returned HTTP 200 with at least one verified adjacent-repo member (`agentQuery.adjacentMembers >= 1`), `agentQuery.slugs` contains only non-home project keys, and every `agentQuery.records` entry carries a non-empty `repoSlug` and `recordId`. The committed JSON receipt replaces temporary store paths and generated fixture IDs with consistent placeholders.
- [ ] `agent-recall-breakthrough-dead-end` reports `PASS`: the plain flagless agent query surfaced at least one breakthrough record tagged `know_fact` and at least one dead-end record tagged `know_fail` (`agentQuery.breakthroughMembers >= 1`, `agentQuery.deadEndMembers >= 1`), each verified against the stored frontmatter tags read back through the memory endpoint.
- [ ] `adjacent-repo-discovery` reports `PASS`: at least one verified pattern crosses the home repo boundary (`discoveries[].verified === true`).
- [ ] `adjacent-knowledge-records` reports `PASS` (local default query): `forge-web` surfaces its `know_fact` record labelled `"Verified fact"` and `forge-docs` surfaces its `know_fail` record labelled `"Ruled out"`, with no swapped labels or labels on plain-fact repos.
- [ ] `scoped-adjacent-recall` reports `PASS`: all 3 seeded repo scopes × 3 seeded queries meet the adjacent-repo member target, and `scopedRecall.foundAdjacentSlugs` includes all seeded repos (`forge-api`, `forge-docs`, `forge-web`).
- [ ] `discovery-verified` reports `PASS`: every member in `discoveries[].members` has `"verified": true` and `"problems": []` (confirmed via browse, memory GET, `>= 3` shared terms, and local store file check).

### Sub-1s latency

- [ ] Plain live agent recall latency is under 1,000 ms (`agentQuery.ms < 1000` in the report JSON and `agent-recall-adjacent-repo` stdout line).
- [ ] `fuzzy-p50-p95-under-budget` reports `PASS`: `100/100` consecutive fuzzy samples returned HTTP 200 with `discoveries > 0` and no `unavailable` field, and `latencyMs.p95` is `< 1000` ms (`latencyMs.p50` and `latencyMs.slowest` are diagnostic fields in the report).
- [ ] `node scripts/check-watercooler-latency.mjs <report.json>` exited `0` with `PASS`, `>= 100` consecutive usable samples, and `p95 < 1000 ms`.

### Evidence and privacy hygiene

- [ ] If committing a run log or report under `docs/verification/`, verify no bearer tokens, API keys, hostnames, or raw user home paths are present (rewrite operator-home paths to `~`).
- [ ] Do not leave temporary `--report` files untracked unless you are committing a sanitized verification receipt.

## 4. Verifying a deployed staging server (external mode)

To check a live staging deployment instead of provisioning a local server, supply `--url`, `--token`, and `--home-namespace`:

```bash
pnpm run verify:watercooler-staging \
  --url https://staging-remnic.example.invalid \
  --token "$REMNIC_STAGING_TOKEN" \
  --home-namespace default-project-origin-<home-hash> \
  --query "<query-answered-by-seeded-corpus>" \
  --report /tmp/g19-external-staging-report.json

node scripts/check-watercooler-latency.mjs /tmp/g19-external-staging-report.json
```

Requirements and differences in external mode:

- **Transport:** `--url` requires HTTPS outside loopback (`http://` is accepted only for `localhost`, `127.*`, or `[::1]`) and rejects embedded credentials, query strings, or fragments.
- **Token scope:** the bearer token must be permitted to call `recall`, `memory_search`, `memory_list`, and `memory_get`.
- **Server and corpus:** enable `watercoolerRecallEnabled`. External mode does not seed; the target must already hold adjacent-repo memories tagged `know_fact` and `know_fail` that answer `--query` (default: `"failing webhook deliveries under load"`).
- **Checks run:** `external-staging-target`, `watercooler-recall-ok`, `fuzzy-p50-p95-under-budget`, `agent-recall-adjacent-repo`, `agent-recall-breakthrough-dead-end`, `adjacent-repo-discovery`, and `discovery-verified` (remote disk check skipped). The scoped matrix and default fixture label checks only run locally.

## 5. Optional: in-process operation-dispatch and isolation canary check

To additionally verify the shared `recall` operation dispatch and confirm an unreadable project namespace never leaks into recall or watercooler discovery across 100 consecutive calls:

```bash
node --conditions=remnic-source --import tsx scripts/bench/cross-repo-watercooler-recall.ts
```

Confirm the output ends with `PASS  live cross-repo watercooler recall`, `100/100` adjacent-repo discoveries with source repo keys, `0/100` unreadable-namespace canary leaks, and `p95 < 1000ms`.

## 6. Troubleshooting

| Symptom | Likely cause | What to check |
| --- | --- | --- |
| `watercooler-recall-ok` fails with `watercooler.unavailable` | Caller token cannot call `memory_search` at `scope: "all"`, or cross-project search exceeded the 3 s cap. | Verify token permissions and namespace `readPrincipals` policies; check server logs for search timeouts. |
| `search-index-warmed` fails or discoveries are empty right after seeding | Boot-time namespace discovery cached the pre-seed namespace list. | Confirm the server restarted onto the seeded corpus before `startupSearchSync` ran (handled automatically in local mode). |
| `agent-recall-adjacent-repo` fails with no `watercooler` field | `watercoolerRecallEnabled` is not enabled on the server. | Confirm `watercoolerRecallEnabled: true` in config when testing the wired live agent path. |
| `adjacent-knowledge-records` fails | Seeded `know_fact` / `know_fail` labels missing, swapped, or emitted on a plain fact. | Re-run with `--keep` and inspect the seeded markdown files under the staged `memory/namespaces/` directory. |
| `fuzzy-p50-p95-under-budget` or `check-watercooler-latency.mjs` fails on latency | The nearest-rank p95 of the 100 samples reached 1,000 ms, or a sample returned `discoveries: 0`. | Inspect `latencyMs.samples` in the `--report` JSON to see which phrasing spiked or missed, and check host CPU contention. |
| `agent-recall-breakthrough-dead-end` fails | The flagless query did not surface a verified adjacent record of each kind. | Check that the probe matches both records and their stored frontmatter has the expected `know_fact` or `know_fail` tag. |

## 7. Staging CI receipt

The `ci/staging` workflow job runs `./scripts/live-cross-repo-watercooler.sh --report docs/verification/g19-fuzzy-recall-latency.json` — covering both G19 smokes (the adjacent breakthrough/dead-end tag smoke and the live-agent watercooler smoke), printing the JSON receipt to stdout, and enforcing the 1 s latency gate in a single step — then posts the combined pass/fail receipt into this runbook: the block between the markers below is replaced on every run. The same receipt goes to the run summary and to the `g19-watercooler-staging-receipt` artifact (receipt JSON, receipt markdown, and the updated runbook). A run that fails either smoke, the latency gate, or the report check still posts a FAIL receipt.

To post a receipt after a local run:

```bash
node scripts/post-watercooler-staging-receipt.mjs docs/verification/g19-fuzzy-recall-latency.json
```

The poster recomputes the combined gate from the raw report (same evaluator as `staging-watercooler-latency-gate`) and exits nonzero when it fails, so local wrappers can treat it as a gate.

<!-- g19-watercooler-staging-receipt:start -->
_Placeholder — the `ci/staging` job replaces this block with the combined pass/fail receipt on every run. The latest committed evidence is the [2027-01-01 receipt](./2027-01-01-watercooler-agent-smoke-receipt.json) and [p95 staging run log](./2027-01-01-watercooler-p95-staging-run.log)._
<!-- g19-watercooler-staging-receipt:end -->
