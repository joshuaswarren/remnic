# Teardown #1 — the 2026-12-24 forensic audit of background maintenance cost

> Refactored on 2026-12-25 into the raw-receipt template (see [README.md](./README.md)).
> Every claim below carries a receipt: a verbatim measured number, a linked issue or PR,
> or a command anyone can re-run. Results the audit could *not* establish are recorded in
> [`honest_negative_results`](#honest_negative_results) instead of being dropped or spun.

## Claim

At 10,000 synthetic memories, #4044 reduced governance scan time from
184.5 s to 0.9 s and sparse-tag contradiction scan time from 30.07 s to 0.12 s.
The before and after runs returned the same pairs at all three measured sizes.

## Scope

One day of forensic auditing (2026-12-24, UTC) over remnic's background work: the
maintenance passes (governance near-duplicates, contradiction scan, entity synthesis
queue), the LLM proxy path, and — because measuring shakes things loose — flaky tests,
dependency breakage, and adjacent recall/backup/MCP surfaces.

Deliverables of the original audit:

- 29 issues filed between 2026-12-24T00:00Z and 2026-12-24T20:08Z (the audit log).
- One fix shipped the same day: PR #4044, "perf(core): maintenance scans skip pairs that
  cannot match (#4042)".
- A follow-up ledger of everything the fix deliberately did *not* cover: #4043.

## Audit log (primary sources)

| Source | Kind | Link |
| --- | --- | --- |
| Pair-scan fix | PR, merged 2026-12-24 | [#4044](https://github.com/joshuaswarren/remnic/pull/4044) |
| Per-run-cost leftovers | issue, open | [#4043](https://github.com/joshuaswarren/remnic/issues/4043) |
| 27 further findings | issues | created 2026-12-24, listed in Receipts below |
| Re-run entry point | script | `scripts/repro-teardown-1-dec24-audit.sh` |

## Method

1. **Measure first.** Synthetic corpora at 2,000 / 5,000 / 10,000 memories, one run per
   cell, on a busy 6-core host.
2. **Attribute to code.** Every hotspot filed with file-and-function citations, not
   narrative ("`maintenance/memory-governance.ts`, `buildSemanticDuplicateEntries`").
3. **Ship the fix with before/after receipts.** #4044 re-ran the audit's cells on both
   sides and checked output identity (the passes return the same pairs).
4. **Ledger the leftovers.** Anything the fix did not cover became #4043, not a footnote.

## Receipts

[Raw reproduction log](./2026-12-24-forensic-audit.receipts.log)

### Pair scan timings before and after #4044

#4042 measured, on synthetic corpora, one run each, on a busy 6-core host (verbatim):

| Pass | Memories | Time |
| --- | ---: | ---: |
| Governance near-duplicates | 2,000 | 17.9 s |
| Governance near-duplicates | 5,000 | 41.0 s |
| Governance near-duplicates | 10,000 | 184.5 s |
| Contradiction scan, sparse tags | 2,000 | 1.3 s |
| Contradiction scan, sparse tags | 5,000 | 7.4 s |
| Contradiction scan, sparse tags | 10,000 | 30.1 s |

#4044 re-ran the same cells after the fix (verbatim):

| Pass | Memories | `main` | this PR |
| --- | ---: | ---: | ---: |
| Governance near-duplicates | 2,000 | 17.9 s | 0.47 s |
| Governance near-duplicates | 5,000 | 41.0 s | 0.47 s |
| Governance near-duplicates | 10,000 | 184.5 s | 0.9 s |
| Governance near-duplicates | 50,000 | not run | 4.1 s |
| Contradiction scan, sparse tags | 2,000 | 1.27 s | 0.05 s |
| Contradiction scan, sparse tags | 5,000 | 7.38 s | 0.11 s |
| Contradiction scan, sparse tags | 10,000 | 30.07 s | 0.12 s |
| Contradiction scan, sparse tags | 20,000 | not run | 0.20 s |

Output identity, verbatim from #4044: "In the governance rows the old and new passes
returned identical pairs (71, 198 and 416 pairs). In the scan rows both sides queued the
same candidates (2, 7 and 7)." The fix changed how much work the passes do, not what they
return.

The claim is scoped to the measured corpora on purpose: the post-fix governance pass can
still do quadratic work in the worst case. A corpus of same-category memories with
identical content, compatible entity references, at least six distinct indexed tokens
and distinct ids makes every memory a look-alike of every earlier one (the index
partitions by category, drops memories under six tokens and checks entity
compatibility), so the candidate enumeration visits each pair and skips it as an exact
copy — an isolated loop model counts ~2.0M pairs at 2,000 memories and ~50.0M at
10,000. Those are model counts, not timings of repository code; no timing receipt is
claimed for that shape. The repro script does count that enumeration on repository
code (2026-12-27): the index lists 1,999,000 and 49,995,000 candidates there, every one
skipped as an exact copy.

### Fixed-budget ablation

The budget is fixed: seeded synthetic corpora at the audit's three scales, counting
candidate pairs instead of seconds. The "Every pair" row is the pre-#4044 shape, a model
count of n(n−1)/2. The other rows are pairs the #4044 index lists on repository code.

| Pass | Corpus | 2,000 | 5,000 | 10,000 | Growth, 10,000 / 2,000 |
| --- | --- | ---: | ---: | ---: | ---: |
| Every pair (model) | any | 1,999,000 | 12,497,500 | 49,995,000 | 25.01x |
| Governance near-duplicates | density-constant (gated) | 13,052 | 32,527 | 65,730 | 5.04x |
| Governance near-duplicates | first generator | 24,865 | 170,647 | 718,070 | 28.88x |
| Governance near-duplicates | look-alike worst case | 1,999,000 | not run | 49,995,000 | 25.01x |
| Contradiction scan, tag pass | sparse tags | 1,163 | 3,017 | 6,218 | 5.35x |

The governance rows are in the [raw log](./2026-12-24-forensic-audit.receipts.log). That
run had no installed dependencies, so it skipped the contradiction row;
[#4236](https://github.com/joshuaswarren/remnic/pull/4236) records it, and the repro
script reproduces it after an install.

> **Honest negative result:** the index does not make the governance pass near-linear on
> every corpus. On the first generator's corpus its work still grew 28.88x for 5x the
> memories, and on the look-alike worst case it saved nothing. See
> [`honest_negative_results`](#honest_negative_results) for all eight.

### Other receipts worth keeping

- [#4069](https://github.com/joshuaswarren/remnic/issues/4069) — encrypted backup
  corruption, measured at the byte level: "the original is 8,192 bytes and the copy from
  the backup is 10,053 bytes. Opening the copy and reading a row fails with
  `SQLITE_CORRUPT`". Data-loss shaped; open at refactor time.
- [#4093](https://github.com/joshuaswarren/remnic/issues/4093) — proxy latency shape:
  every proxied call ends on a multiple of 100 ms (the `CANCEL_POLL` cadence), measured
  over 40 embeddings calls to a stand-in loopback member.
- [#4071](https://github.com/joshuaswarren/remnic/issues/4071) — flaky test margin,
  measured: the fake child process answers at 510 ms against a 500 ms caller deadline,
  "15 ms to spare".
- [#4090](https://github.com/joshuaswarren/remnic/issues/4090) — flaky reclaimer:
  `Expected values to be strictly equal: 2 !== 1` in CI, "the only failure in 7,410
  tests".
- [#4084](https://github.com/joshuaswarren/remnic/issues/4084) — the nightly
  contradiction scan judges the same review-queued pairs every run and sends the judge
  one very large request.
- [#4043](https://github.com/joshuaswarren/remnic/issues/4043) — the leftovers ledger:
  governance apply rewrites the whole restore manifest per action (quadratic bytes), and
  the costs that "change a stored format or a retry policy, not only how much work a
  pass does". Open at refactor time.

### Full issue ledger (the audit log), state at refactor time 2026-12-25

29 issues: 13 open, 16 closed. Recount with the repro script's step 1.

| # | State | Finding |
| ---: | --- | --- |
| 4039 | closed | LLM proxy: one large request can stop an embedding or chat pool for everyone |
| 4042 | closed | Maintenance scans compare every pair of memories (the headline) |
| 4043 | open | Per-run costs left after the pair-scan fix |
| 4045 | open | Graph recall scores a weak hit's neighbor as if the best hit led to it |
| 4046 | closed | A codegraph trace compiles the same SQL again for every node it finds |
| 4048 | closed | Local LLM: a server's 400 memory-guard refusal dead-letters small extraction windows |
| 4050 | closed | Capsules and continuity tools do not hand back what they were given |
| 4051 | closed | Capsule overwrite import can rewind the corpus version |
| 4052 | closed | capsule_export/import refuse a client-injected sessionKey |
| 4053 | open | MCP tools advertise schemas that tools/call does not enforce |
| 4054 | closed | Four quadratic costs still left after #4044 |
| 4059 | closed | Recalls wait behind local model calls nobody is waiting for |
| 4061 | open | Projection swap: narrow gaps left after #4021 |
| 4063 | closed | Recall without the projection looks only at rules past 48 rules |
| 4066 | open | First recall after a restart shares the event loop with warm-up |
| 4069 | open | Encrypted backup damages every non-UTF-8 file and reports success |
| 4071 | open | Flaky test: codex-subscription provider timeout has 15 ms to spare |
| 4078 | closed | A full model server makes recall wait and leaves it empty |
| 4080 | closed | A memory file without an updated date counts as newest on every read |
| 4081 | open | LLM proxy: an out-of-memory target ends the call while another target is free |
| 4083 | open | Recognition tier waits up to 30 s for a model server that does not answer |
| 4084 | closed | Nightly contradiction scan re-judges queued pairs in one giant request |
| 4085 | closed | cross-spawn 7.0.6 in the lockfile is vulnerable to CVE-2026-137199 |
| 4090 | open | Flaky test: two ownerless-lock reclaimers sometimes run two builds |
| 4093 | closed | LLM proxy: every call ends on a multiple of 100 ms |
| 4096 | open | 5-field grounded write contract for current-turn memory emission |
| 4102 | open | Drift pairs store a hash only for the preference memory |
| 4103 | closed | transformers 5.25 removed TrainingArguments.warmup_ratio |
| 4108 | open | Contradiction scan pairs a memory with itself on duplicate ids |

## honest_negative_results

What the audit could not establish, tried and dropped, or got wrong. Recorded here
because a teardown without its negatives oversells the method.

1. **The headline numbers are not reproducible anymore, by design.** #4044 removed the
   quadratic passes, so re-running the original measurement on current `main` cannot
   reproduce 184.5 s — it measures sub-second cells. The repro script therefore re-times
   the *post-fix* pass and checks the growth shape instead of chasing the dead numbers.
   *Addendum, 2026-12-27 (the fixed-budget count):* the repro script's first generator
   was itself quadratic-shaped after the fix. It drew bodies from a fixed 9,000-word
   vocabulary, so look-alikes grew denser with the store, and it chained its near-copies
   (every 12th memory copied memory i−12, which is itself every 12th), so all multiples
   of 12 formed one growing clique. On that corpus the post-fix index still enumerated
   24,865 → 170,647 → 718,070 pairs at 2,000 / 5,000 / 10,000 (28.88x; 1.4% of the
   universe at 10,000), and the first script's wall-clock gate passed it at 10.75x. A
   work count does not. The script now counts work instead of time, gates on a
   density-constant corpus with unchained copies (13,052 → 32,527 → 65,730, 5.04x), and
   reports the first generator's corpus as this negative.
2. **Single-run methodology.** Every cell was one run on a busy 6-core host: no repeats,
   no variance, no CI-stable baseline. #4044 itself says to "read the ratio and not the
   absolute times". The absolute values are receipts of *shape* (quadratic vs flat), not
   of magnitude.
3. **Synthetic corpora only.** All measurements ran on generated stores whose category
   and tag distributions do not match any real memory directory. No absolute transfer to
   production stores is claimed anywhere in the audit.
4. **Two of the day's 29 findings were not remnic defects.** #4085 (cross-spawn CVE in
   the lockfile) came from Dependabot and #4103 (transformers 5.25 dropping
   `warmup_ratio`) from an install-and-run review on #3901. The maintenance-cost audit
   surface predicted neither; crediting them to it would be dishonest.
5. **Two flaky tests were observed once each and were not reproduced on demand.** #4071
   and #4090 failed once in CI each. The audit's one-run method cannot measure flake
   rates; both remain open with cause analysis but no deterministic reproduction.
6. **The fix deliberately did not clear the ledger.** The audit checked and reported the
   negative: #4043's costs "are not changed by that fix: each one changes a stored format
   or a retry policy", and #4054 found four more quadratic-shaped costs after the fix.
   Claiming "the audit fixed the quadratic scans" would hide that the format-class costs
   were still open.
7. **Not everything filed was measured.** #4084's judge findings came from reading the
   scan's per-run cost, and #4093's 100 ms cadence from a stand-in loopback member, not a
   live upstream pool. Both are receipts of *mechanism*, not of production magnitude.
8. **The audit did not finish its own backlog.** 13 of 29 issues were still open at
   refactor time (2026-12-25), including the data-loss-shaped encrypted-backup
   corruption (#4069). A one-day audit clears its findings slowly; the ledger, not the
   teardown, is the memory. The repro script re-derives this split from the ledger table
   above and reports any live drift since as a receipt (#4069 closed the same night).

## Reproduce

[View the reproduce script](https://github.com/joshuaswarren/remnic/blob/main/scripts/repro-teardown-1-dec24-audit.sh).
Run it from the root of a Remnic checkout:

```bash
./scripts/repro-teardown-1-dec24-audit.sh
```

The script reproduces the audit steps against the current tree and prints one
`[receipt]` line per step. It runs repository code through `tsx` when the repo has one
(`node_modules/.bin/tsx`, or `REMNIC_TSX_BIN`), otherwise through Node's built-in
TypeScript support (Node >= 22.15, probed first). Without an install the governance
pass, the candidate index and the ledger receipts still run: none of them imports
anything beyond Node. The contradiction scan's module graph imports the repo's
dependencies (`zod` first), so its tag-pass rows skip loudly, naming the missing
package, until they are installed; with them the same run adds rows of indexed
1,163 → 3,017 → 6,218 candidates at the audit's scales, 5.35x, output-identical to
the every-pair reference at all three scales. With neither runner, the measurement
skips loudly.

1. Environment receipt (date, HEAD, node version, runner).
2. Recount the audit ledger twice. Live, through `gh` (issues created 2026-12-24;
   open/closed split). Snapshot, from the ledger table above (29 issues, 13 open /
   16 closed, audit range #4039..#4108 — the state at refactor time). A state that
   moved since the snapshot is a drift receipt, never a failure. Skips loudly when
   `gh` is unavailable or unauthenticated (`REMNIC_SKIP_LEDGER=1` forces the skip).
3. Verify the fix markers still exist in source: the once-per-tokenization candidate
   index in `maintenance/semantic-duplicate-candidates.ts` and the once-per-memory tag
   sets in `contradiction/contradiction-scan.ts`.
4. Run the fixed-budget ablation (`scripts/repro-teardown-1-dec24-audit.measure.mts`):
   seeded synthetic corpora at the audit's scales (2,000 / 5,000 / 10,000), counting
   work instead of timing it — the every-pair count of the #4042 shape (n(n−1)/2, the
   model figure above) against the pairs the #4044 candidate index actually enumerates,
   for the governance near-duplicate pass and the contradiction tag pass, with
   every-pair references checking output identity. Three governance shapes: a
   density-constant corpus (gated on near-linear growth), the first generator's corpus
   (reported, see negative #1), and the look-alike worst case. Wall-clock is printed
   to stderr, as context only.
5. Re-derive each of the eight `honest_negative_results` below as a receipt, from the
   snapshot table and the live ledger, and fail if the draft stops citing a figure the
   receipts restate.

Honesty note: the script reproduces the audit's *method*, not its numbers. The audit's
exact corpus generator is not preserved, so the script plants deterministic near-copies
(every 12th memory) instead; its pair counts (≈ n/12) are therefore *not* comparable to
#4044's output-identity counts (71 / 198 / 416), and no claim rests on them being equal.

Steps that need network auth or an installed toolchain skip with a receipt instead of
failing, so the script is safe to run cold. Exit status reflects verification failures
only.

Sample output from the finalized script (2026-12-27) is committed in
`teardowns/2026-12-24-forensic-audit.receipts.log` alongside this document.
