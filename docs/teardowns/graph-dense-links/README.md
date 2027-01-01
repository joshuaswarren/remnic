# Teardown #11 candidate: does the dense-link index cut endpoint reads in the graph-recall adjacency build?

> Selected 2027-01-01. This is a scaffold, not a published teardown.
> [Teardown index](../../../teardowns/README.md)

| Field | Choice |
| --- | --- |
| Source PR | [#4279](https://github.com/joshuaswarren/remnic/pull/4279), merged 2027-01-01 as [`7df0b83fa`](https://github.com/joshuaswarren/remnic/commit/7df0b83fa0805dd06969fe7653923fe74de6a189) |
| Kernel | `linkPosition`, called from `foldUndirected` in [`graph-activation-adjacency.ts`](../../../packages/remnic-core/src/graph-activation-adjacency.ts): the cold `buildActivationAdjacency` fold that gives every entity and time link a row at both ends. A list under 32 rows still scans linearly; at 32 or more it builds a per-list index by `type:label` and destination, so a link into a hub is one lookup instead of a scan of the shorter endpoint's list |
| Baseline | The pre-#4279 fold, reimplemented in the planned [`bench.mts`](#before-publishing): `rows.findIndex` over the shorter endpoint's list for every link, whatever its length |
| Fixed dependencies | Node 22.13.0, pnpm 10.32.1, tsx 4.23.0, pinned in [`receipt.json`](./receipt.json) and the lockfile |
| Target hardware | One CPU process on Node, no GPU. The receipt counts endpoint reads, so the rows must not depend on the host |
| Receipt | [`receipt.json`](./receipt.json), schema v1. The committed file is the empty stub: `commit`, `hardware` and `verdict` are `null` and `rows` is `[]`. [`SHA256SUMS`](./SHA256SUMS) pins its bytes |

## Question

#4279 reports that its new 129-node test cost **644,608 endpoint reads** on the parent for
8,256 dense links and **74,158** after the change (8.7× fewer), with the folded rows unchanged
in order ([PR body](https://github.com/joshuaswarren/remnic/pull/4279); the test is
`dense entity links keep exact row order without rescanning a hub on every insert` in
[`graph-activation-adjacency.test.ts`](../../../packages/remnic-core/src/graph-activation-adjacency.test.ts),
which counts reads through a `get to()` accessor and asserts `reads < rows.length * 24`).

Does the dense-link index deliver that reduction at fixed, larger scales, with the exact
row order the two-pass reference produces?

## The one ablation

Planned; nothing has run yet. The receipt pins the inputs so the bench cannot drift:

- **Fixture.** For each node count in `nodeCounts` (129, 257, 513), link every node to the
  64 nodes after it, one `entity` type and label, weight 1, floor 0: `64 × nodeCount` rows.
  The counts are at least `2 × 64`, so no link's reverse is also generated and every row
  is a distinct undirected link. The 129-node fixture is the #4279 test's, so that row is
  the anchor: if the kernel is unchanged it must land on the PR's two counts.
- **Two folds, same rows.** Run the pre-#4279 fold and the production
  `buildActivationAdjacency` over the same rows, counting each read of a row's `to` through
  an accessor, the test's method.
- **Parity.** Compare both outputs to `referenceAdjacency`, the two-pass reference the test
  keeps, for exact order per node.
- **Counted, never timed.** #4279 itself flags its timing table as host-noisy and names
  fewer lookups during dense builds as the reproducible gain, not a warm or end-to-end
  recall speedup.

## Receipt schema (v1)

[`receipt.json`](./receipt.json) pins the harness fields and, once measured, one counted row
per node count. The planned `bench.mts` prints the same canonical JSON; the validator,
[`validate-receipt.mjs`](./validate-receipt.mjs), enforces this structure:

| Field | Meaning |
| --- | --- |
| `schemaVersion` | 1 |
| `teardown` | `graph-dense-links` |
| `status` | `empty-scaffold` (committed: nothing measured) or `measured` (one row per node count) |
| `commit` | `null` in the stub. When measured, the full 40-hex sha the bench ran against |
| `hardware` | `null` in the stub. When measured, exactly `{ platform, arch, cpu, gpu }`, with `gpu` a model string or `null`. Recorded so a reader can see the rows are host-independent counts; `reproduce` reports it and never compares it |
| `verdict` | `null` in the stub. When measured, `reproduced` only if every row has `identicalRows: true` and `indexedReads < baselineReads`; otherwise `not-reproduced`. The validator rejects a verdict that disagrees with the rows |
| `dependencies` | exact pins: node 22.13.0, pnpm 10.32.1, tsx 4.23.0 |
| `fixedInputs` | `nodeCounts` 129, 257, 513; `linkOffsets` 64; `floor` 0; `indexThresholdRows` 32, the `rows.length < 32` branch of `linkPosition`; `edgeType` `entity` |
| `rows` | one row per node count when measured: `nodeCount`, `links` (= `nodeCount × linkOffsets`), `baselineReads`, `indexedReads`, `identicalRows` |

The file is byte-pinned in canonical formatting (two-space indent, one trailing newline),
so a drifted receipt cannot pass [`SHA256SUMS`](./SHA256SUMS) even when its structure is
valid.

## Run it

```bash
./docs/teardowns/graph-dense-links/run.sh             # validate the pinned receipt; prints it
./docs/teardowns/graph-dense-links/run.sh reproduce   # rerun the bench against the pinned receipt
```

While `receipt.json` is the empty stub, `reproduce` **fails cleanly**: exit 1, one `FAIL`
line on stderr, nothing on stdout.

```
[receipt] FAIL: receipt.json is an empty stub (status empty-scaffold): pin a measured receipt before reproducing
```

Nothing can pass for a reproduction before a receipt is pinned. The default mode is the
CI gate: it validates the stub (structure, dependency pins, bytes) and exits 0, which is
what lets the run-twice check ([`scripts/check-teardown-scripts.mjs`](../../../scripts/check-teardown-scripts.mjs))
pin the stub's bytes from the first commit. stdout is the receipt and repeats exactly;
tool checks and the verdict go to stderr.

Once a receipt is pinned, `reproduce` runs `node --import tsx bench.mts`, validates the
fresh receipt, and fails unless its `verdict` and `rows` equal the pinned ones. `commit`
and `hardware` are reported, not compared: the counts must reproduce on any host.

## Before publishing

- [ ] Write `bench.mts`: build the fixture for the three node counts, run the baseline and
      production folds over the same counted rows, check both against `referenceAdjacency`,
      and print the receipt JSON with one row per node count.
- [ ] Recapture the pin in the same pull request, writing beside the receipt and moving
      over it only when the bench succeeds. The pinned Node 22.13.0 does not strip `.mts`
      types without the loader, so the bench runs through `node --import tsx` like the
      sibling teardowns, and a bare redirect truncates the pin before the bench starts:

      ```bash
      node --import tsx docs/teardowns/graph-dense-links/bench.mts \
        > docs/teardowns/graph-dense-links/receipt.json.next \
        && mv docs/teardowns/graph-dense-links/receipt.json.next docs/teardowns/graph-dense-links/receipt.json
      ```

      then refresh [`SHA256SUMS`](./SHA256SUMS) and flip the CI job in
      [`.github/workflows/teardown-scripts.yml`](../../../.github/workflows/teardown-scripts.yml)
      from "reproduce fails on the stub" to "reproduce matches the pin".
- [ ] Confirm the 129-node row lands on the PR's 644,608 and 74,158 reads, or record in
      `honest_negative_results` why it does not.
- [ ] Carry #4279's own negatives into the page: warm traversal did not speed up
      (11.47 → 13.36 ms on the dense graph, 0.100 → 0.121 ms on the sparse one); the gain
      is fewer lookups during dense builds, not an end-to-end recall speedup; the index
      costs extra maps on dense lists; a hub connected only to sparse leaves builds none.
- [ ] Write the page from [`TEMPLATE.md`](../../../teardowns/TEMPLATE.md), including
      `honest_negative_results`, and add it to the index.
