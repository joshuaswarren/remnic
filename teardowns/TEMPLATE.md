<!--
teardowns/TEMPLATE.md — the raw-receipt teardown form. See README.md.

Write the audit below, then remove every HTML comment and fill every
{{placeholder}} before publishing.
-->

# Teardown #{{N}} — {{one-line title: what was audited}}

> Published {{YYYY-MM-DD}} as a raw-receipt teardown (see [README.md](./README.md)).
> Every claim below carries a receipt: a verbatim measured number, a linked issue or PR,
> or a command anyone can re-run. Results the audit could *not* establish are recorded in
> [`honest_negative_results`](#honest_negative_results) instead of being dropped or spun.

## Claim

{{One or two sentences: the single testable statement this teardown makes, with the
numbers that carry it. If you cannot point at a receipt in Receipts for a sentence, cut
the sentence.}}

## Scope

{{The surface the audit covered and its deliverables: what was filed, what was fixed,
what was left open. Name the dates and the boundaries.}}

## Audit log (primary sources)

| Source | Kind | Link |
| --- | --- | --- |
| {{headline fix or finding}} | {{PR, issue, or log}} | {{link}} |
| {{per-run leftovers}} | {{issue, state}} | {{link}} |
| {{further findings}} | issues | listed in Receipts below |
| Re-run entry point | script | `scripts/repro-teardown-{{N}}-{{slug}}.sh` |

## Method

{{Numbered steps: what the audit actually did, so this text and the repro script cannot
drift apart. Name the corpora, the scales, and the run counts.}}

1. {{step}}
2. {{step}}

## Receipts

{{Verbatim measured tables and quotes, each with a link. Narrative claims without a
receipt are not allowed here. Include the full ledger of issues/PRs the audit filed.}}

### {{Headline receipt}}

| {{column}} | {{column}} |
| --- | ---: |
| {{verbatim number}} | {{verbatim number}} |

### Fixed-budget ablation

{{Hold the budget fixed (same seeds, same scales) and count work, not wall-clock. One row
for the baseline, one per variant, including the variants that did not help.}}

| Variant | Corpus | {{small}} | {{medium}} | {{large}} | Growth, {{large}} / {{small}} |
| --- | --- | ---: | ---: | ---: | ---: |
| {{baseline}} | {{corpus}} | {{count}} | {{count}} | {{count}} | {{ratio}} |
| {{with the fix}} | {{corpus}} | {{count}} | {{count}} | {{count}} | {{ratio}} |

> **Honest negative result:** {{the row where the fix did not help, in one or two
> sentences}}. See [`honest_negative_results`](#honest_negative_results) for the rest.

### Other receipts worth keeping

- {{Link to the issue and quote the observed result.}}

## honest_negative_results

{{REQUIRED, exactly this heading. What the audit could not establish, hypotheses
falsified, non-reproductions, findings that turned out to be external, and backlog the
audit did not clear. A teardown without its negatives oversells the method.}}

1. **{{negative result}}.** {{what was tried, what it showed}}.

## Reproduce

```bash
./scripts/repro-teardown-{{N}}-{{slug}}.sh
```

{{Link to the reproduce script and give the command, required tools, and working
directory. Describe what the script checks and what it skips. Print one `[receipt]`
line per step and exit nonzero if verification fails. See the
[maintenance audit example](./2026-12-24-forensic-audit.md#reproduce).}}

{{Link to the raw output from the publish run. Keep the log alongside this document.
Remove secrets and identifying details before you commit it.}}
