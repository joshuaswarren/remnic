# Verification: live cross-repo watercooler discovery results (G19)

Run: 2027-01-02T00:01:07Z (UTC) · Commit under test: `72da866a1407b4b37b572686eb5422c91ecdb53f` (`main`)
Environment: node v24.24.0, pnpm 10.32.1, smoke mode `local`

**Result: PASS.** A plain agent query from `forge-api` returned two verified
records from two other repos in 171.1 ms, against a 1,000 ms budget. All 13
checks passed.

## Scope

The smoke starts a real Remnic server on a loopback port and queries it over
HTTP. The corpus is synthetic: three temporary git repos seeded with six
memories. These results do not cover a deployed staging server or a
production-size memory store. External mode was not run because no
`REMNIC_STAGING_*` target was configured.

## Command

```bash
./scripts/live-cross-repo-watercooler.sh --report <report-path>
node scripts/check-watercooler-latency.mjs <report-path>
```

Both commands exited `0`. The smoke took 21 s.

## Adjacent-repo discovery

Query: `failing webhook deliveries under load`, sent without a `watercooler`
flag. Home repo: `forge-api` (`project-origin-8df526f2`).

| Source repo | Project | Kind | Score | Verified | Record |
| --- | --- | --- | --- | --- | --- |
| `forge-web` | `project-origin-dd165e50` | `know_fact` (breakthrough) | 1.49 | yes | `seeded-project-origin-dd165e50` |
| `forge-docs` | `project-origin-a6f6f231` | `know_fail` (dead end) | 1.46 | yes | `seeded-project-origin-a6f6f231` |

- `forge-web`: "Verified fact: forge-web shares the ingest pipeline contract:
  webhook deliveries that fail are retried by the scheduler using exponential
  backoff."
- `forge-docs`: "Ruled out: forge-docs can drop exponential backoff: the ingest
  pipeline scheduler retries failed webhook deliveries at a fixed interval."

Verified means the harness found the record in the reported namespace, matched
its stored text, and found its file in the staging store. The scores come from
the separate `watercooler: true` recall, which returned the same two records.

The scoped matrix also passed: three home repos by three queries, with
adjacent records found from `forge-api`, `forge-web` and `forge-docs`.

## Latency

| Measurement | This run | [2027-01-01](./2027-01-01-watercooler-agent-smoke-receipt.json) | [2026-12-30](./2026-12-30-watercooler-agent-smoke-receipt.md) |
| --- | --- | --- | --- |
| Plain agent query | 171.1 ms | 131.3 ms | 265.4 ms |
| Cold watercooler recall | 236.0 ms | 121.6 ms | 182.4 ms |
| Fuzzy p50 (50 samples) | 94.3 ms | 99.6 ms | 146.6 ms |
| Fuzzy p95 (50 samples) | 214.9 ms | 143.9 ms | 223.9 ms |
| Fuzzy slowest (50 samples) | 535.4 ms | 156.5 ms | 259.4 ms |

All 50 fuzzy samples returned HTTP 200 with a discovery. With 50 samples, the
nearest-rank p99 is the slowest sample.

The slowest sample is higher than in the earlier runs. It was the first of the
50, and the second was next at 360.9 ms. The host was busy with other work
(1-minute load average about 100), so treat differences between runs as noise,
not a trend. The cause of the slow first sample was not investigated.

## Hosted CI on the same commit

The [`ci/staging` run](https://github.com/joshuaswarren/remnic/actions/runs/53206836889)
for `72da866a1` passed both the smoke job and
`staging-watercooler-latency-gate` on 2027-01-01. Its latency figures are not
copied here; the numbers above are from the local run only.

## Artifacts

- [JSON receipt](./2027-01-02-watercooler-live-discovery-receipt.json): the script's stdout
- [Full report](./2027-01-02-watercooler-live-discovery-report.json): every check and raw latency sample
- [Run log](./2027-01-02-watercooler-live-discovery-run.log)

In these files, generated record IDs are replaced with `seeded-<project>`, the
temporary staging directory with `<staging-root>` and the report path with
`<report-path>`. Nothing else was changed. The latency gate also passes on the
committed report.

To repeat the check, follow the [runbook](./watercooler-discovery-runbook.md).
