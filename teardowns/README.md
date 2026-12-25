# Teardowns

Raw-receipt teardowns: forensic audits of remnic subsystems, refactored into a
repeatable template so the next teardown starts from a form, not a blank page.

House rule this template serves (AGENTS.md): the currency is a durable receipt — a
merged PR, a passing test run, command output, a linked GitHub issue. No receipt, no
credit.

## The template

Every teardown is one markdown file named `YYYY-MM-DD-<slug>.md` with these sections:

1. **Header** — what was audited, when, and a pointer to the template. Every claim
   carries a receipt.
2. **Scope** — the surface the audit covered, and its deliverables.
3. **Audit log** — the primary sources: issues, PRs, log excerpts, and the re-run
   script. This is what future readers cite.
4. **Method** — what the audit actually did, step by step, so the repro script and the
   text cannot drift apart.
5. **Receipts** — verbatim measured tables and quotes, each with a link. Narrative
   claims without a receipt are not allowed here.
6. **`honest_negative_results`** — REQUIRED, with exactly this heading. What the audit
   could not establish, hypotheses falsified, non-reproductions, findings that turned
   out to be external, and backlog the audit did not clear. A teardown without its
   negatives oversells the method.
7. **Reproduce** — the script that re-runs the audit steps, what each step does, and
   what it skips loudly when tooling is missing.

## The repro script

Each teardown ships `scripts/repro-teardown-<n>-<slug>.sh` (shell) or `.py` (python)
that re-runs the audit steps:

- One `[receipt]` line per step, so the output is itself evidence.
- Optional steps (network, toolchain) skip loudly with a receipt instead of failing.
- Exit status reflects verification failures only.
- Machine-independent: no absolute home paths, no machine names, `~`/`$HOME` in examples.

## Index

| # | Date | Teardown | Repro script |
| --- | --- | --- | --- |
| 1 | 2026-12-24 | [Forensic audit of background maintenance cost](./2026-12-24-forensic-audit.md) | `scripts/repro-teardown-1-dec24-audit.sh` |
