# Teardowns

Raw-receipt teardowns are forensic audits of remnic subsystems and related open-source
projects. Read them on the
[public teardown site](https://joshuaswarren.github.io/remnic/teardowns/).

The rule is simple: every claim needs a durable receipt — a merged PR, a passing
test run, command output, or a linked issue. No receipt, no credit.

## The template

The form is [`TEMPLATE.md`](./TEMPLATE.md). Every teardown is one markdown file named
`YYYY-MM-DD-<slug>.md` with these sections:

1. **Header** — what was audited, when, and a pointer to the template. Every claim
   carries a receipt.
2. **Claim** — one or two testable sentences: the single statement the teardown makes,
   with the numbers that carry it. If a sentence has no receipt in Receipts, it does
   not belong in the teardown.
3. **Scope** — the surface the audit covered, and its deliverables.
4. **Audit log** — the primary sources: issues, PRs, log excerpts, and the re-run
   script. This is what future readers cite.
5. **Method** — what the audit actually did, step by step, so the repro script and the
   text cannot drift apart.
6. **Receipts** — verbatim measured tables and quotes, each with a link. Narrative
   claims without a receipt are not allowed here. Include a fixed-budget ablation table
   (same seeds and scales, work counted instead of timed), followed by a callout naming
   the honest negative result it shows.
7. **`honest_negative_results`** — REQUIRED, with exactly this heading. What the audit
   could not establish, hypotheses falsified, non-reproductions, findings that turned
   out to be external, and backlog the audit did not clear. A teardown without its
   negatives oversells the method.
8. **Reproduce** — the script that re-runs the audit steps, what each step does, and
   what it skips loudly when tooling is missing.

## The repro script

Each teardown ships `scripts/repro-teardown-<n>-<slug>.sh` (shell) or `.py` (python)
that re-runs the audit steps:

- One `[receipt]` line per step, so the output is itself evidence.
- Optional steps (network, toolchain) skip loudly with a receipt instead of failing.
- Exit status reflects verification failures only.
- stdout is identical on every run. Clocks, timings and other run context go to stderr.
- Machine-independent: no absolute home paths, no machine names, `~`/`$HOME` in examples.

CI runs every teardown's scripts twice and fails if one is missing, errors, or prints
different stdout the second time. Check locally with `node scripts/check-teardown-scripts.mjs`.

## Publish

One command validates, commits, pushes and opens the PR. See the
[weekly publish workflow](https://github.com/joshuaswarren/remnic/blob/main/docs/teardowns/README.md).

## Preview the site

From the repository root, run `uvx --from mkdocs==1.6.1 mkdocs serve`.
Open <http://127.0.0.1:8000/remnic/teardowns/>.

## Next candidates

Teardown #10: [does the scoped LCM search stop ranking archive-wide hits?](https://github.com/joshuaswarren/remnic/blob/main/docs/teardowns/lcm-prefix-bm25/README.md), scaffolded with a pinned measured JSON receipt.

Teardown #11: [does the dense-link index cut endpoint reads in the graph-recall adjacency build?](https://github.com/joshuaswarren/remnic/blob/main/docs/teardowns/graph-dense-links/README.md), scaffolded with a pinned empty JSON receipt stub whose `reproduce` mode fails cleanly until a receipt is pinned.

Teardown #12: [does entity resolution do less alias work because aliases are prepared once, or because a token index skips entities?](https://github.com/joshuaswarren/remnic/blob/main/docs/teardowns/entity-prepared-aliases/README.md), scaffolded with a pinned empty JSON receipt stub and a bench that already runs.

Teardown #13: [why did sharing one `termFreq` pass in TTC deep-recall scoring only buy 1.32×?](https://github.com/joshuaswarren/remnic/blob/main/docs/teardowns/ttc-scoring-termfreq/README.md), pinned with a measured counting receipt (`fcaf6a1d5`, #4205) and a one-command reproducible run.

## Weekly roundups

- [2026-12-30](./2026-12-30-weekly-roundup.md): graph-recall PageRank, and sparse KV reuse with DFlash2

## Index

| # | Date | Teardown | Repro script |
| --- | --- | --- | --- |
| 1 | 2026-12-24 | [Forensic audit of background maintenance cost](./2026-12-24-forensic-audit.md) | `scripts/repro-teardown-1-dec24-audit.sh` |
| 2 | 2026-12-28 | [SelfForge-35B Gen-8.1 solves 41 of 42 unseen GPU kernels](./2026-12-28-selfforge-gen81-unseen-v5h.md) | `scripts/repro-teardown-2-selfforge-gen81-unseen-v5h.py` |
| 3 | 2026-12-30 | [Graph-recall PageRank: fewer Map calls, identical rankings](./2026-12-30-graph-recall-pagerank.md) | [`teardowns/graph-recall-pagerank/run.sh`](./graph-recall-pagerank/run.sh) |
| 4 | 2026-12-30 | [Sparse KV reuse and DFlash2 on Gemma 4](https://github.com/joshuaswarren/remnic/blob/main/docs/teardowns/sparse-kv-dflash2/README.md) | [`docs/teardowns/sparse-kv-dflash2/run.py`](https://github.com/joshuaswarren/remnic/blob/main/docs/teardowns/sparse-kv-dflash2/run.py) |
| 5 | 2026-12-30 | [Remnic's HNSW index lost 4 of 4,800 top-8 results](https://github.com/joshuaswarren/remnic/blob/main/docs/teardowns/hnsw-recall/README.md) | [`docs/teardowns/hnsw-recall/run.sh`](https://github.com/joshuaswarren/remnic/blob/main/docs/teardowns/hnsw-recall/run.sh) |
| 6 | 2026-12-30 | [Packed MMR token masks walk 4.4–4.9× fewer compare steps than the token sets they replaced](https://github.com/joshuaswarren/remnic/blob/main/docs/teardowns/mmr-packed-tokens/README.md) | [`docs/teardowns/mmr-packed-tokens/run.sh`](https://github.com/joshuaswarren/remnic/blob/main/docs/teardowns/mmr-packed-tokens/run.sh) |
| 9 | 2026-12-30 | [At default settings, half of packed MMR's speedup came from caching](https://github.com/joshuaswarren/remnic/blob/main/docs/teardowns/mmr-token-cache/README.md) | [`docs/teardowns/mmr-token-cache/run.sh`](https://github.com/joshuaswarren/remnic/blob/main/docs/teardowns/mmr-token-cache/run.sh) |
