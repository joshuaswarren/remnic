# Teardown #12 candidate: why does entity resolution do less alias work after #4207?

> Selected 2027-01-01. This is a scaffold: the bench runs, but no result is pinned or claimed yet.
> [Teardown index](../../../teardowns/README.md)

## Target

[#4207](https://github.com/joshuaswarren/remnic/pull/4207), merged 2027-01-01 as
[`ac92fe58f`](https://github.com/joshuaswarren/remnic/commit/ac92fe58fb405a3b665b7b1fff221e50460ef48e),
changed how recall matches entity aliases against recent turns. It made two changes at once:

1. **Prepare once.** Each alias is normalized and tokenized once per entity index. Before, that
   happened again for every alias on every turn.
2. **Skip entities.** A token index picks the entities that share a word with the turn, so the rest
   are never scored. A turn with a non-ASCII letter or digit skips this step and scans every entity.

Both live in [`entity-prepared-aliases.ts`](../../../packages/remnic-core/src/entity-prepared-aliases.ts).
The PR reports 3.51–4.79× faster with a cold table and 11.53–27.46× with a warm one, and times both
changes together.

## Question

How much of the saved work comes from each change, and how much is left when one accented word in a
turn turns the index off?

## The ablation

[`bench.mts`](./bench.mts) resolves the same eight turns against 300, 1,200 and 4,800 entities. The
names, aliases and turns follow the PR's own bench. Each size runs twice: with the plain ASCII turns,
and with `café` added to every turn. That word matches no alias, so only the fallback changes.

The baseline uses the pre-#4207 scorer that the repo keeps as a test oracle. The other arm uses the
production table, token index and scorer. The bench counts work and times nothing.

## Receipt

[`receipt.json`](./receipt.json) is an empty stub: `commit`, `hardware` and `verdict` are `null` and
`rows` is `[]`. [`SHA256SUMS`](./SHA256SUMS) pins its bytes, and
[`validate-receipt.mjs`](./validate-receipt.mjs) enforces the schema. A measured receipt has one row
per entity count and turn text:

| Field | Meaning |
| --- | --- |
| `aliases` | Distinct aliases in the index. Production prepares each one once |
| `baselinePairs` | Alias-turn pairs the old code scored, normalizing the alias each time |
| `indexedPairs` | Alias-turn pairs production scores |
| `postingVisits` | Token-index entries production reads to choose entities |
| `identicalCandidates` | Whether both arms return the same entities, winning aliases, scores and order |

`aliases` against `baselinePairs` shows the first change. `indexedPairs` against `baselinePairs` shows
the second, and `postingVisits` is what the second costs.

The verdict is `reproduced` when every row has identical candidates and fewer `aliases` than
`baselinePairs`, and every ASCII row has fewer `indexedPairs` than `baselinePairs`. Otherwise it is
`not-reproduced`.

## Run it

```bash
./docs/teardowns/entity-prepared-aliases/run.sh             # validate and print the pinned receipt
./docs/teardowns/entity-prepared-aliases/run.sh bench       # print a fresh measured receipt
./docs/teardowns/entity-prepared-aliases/run.sh reproduce   # compare a fresh run with the pinned receipt
```

`bench` and `reproduce` need `pnpm install`. `bench` refuses to run while the measured sources have
uncommitted changes, because the receipt names a commit. `reproduce` exits 1 until a measured receipt
is pinned; after that it compares `verdict` and `rows`, not `commit` or `hardware`.

## Limits to carry into the page

- The bench mirrors the loop in `resolveRecentTurnCandidates`, which is not exported. The two
  resolvers that match the query itself are not measured.
- The fixture shares ten first names and a few `alt` words across all entities, so its turns match more
  entities than turns about uniquely named entities would.
- Counts are not times. A scored pair also costs less after #4207, and these rows do not show that.

## To publish

- [ ] On a clean checkout of `main` with Node 22.13.0, pin the receipt:

      ```bash
      cd docs/teardowns/entity-prepared-aliases
      ./run.sh bench > /tmp/receipt.json && mv /tmp/receipt.json receipt.json
      sha256sum receipt.json > SHA256SUMS
      ```

- [ ] In the `entity-prepared-aliases-receipt` job of
      [`teardown-scripts.yml`](../../../.github/workflows/teardown-scripts.yml), replace the last two
      steps with `run.sh reproduce`, and update the stub assertions in
      [`the test`](../../../tests/teardown-entity-prepared-aliases.test.mjs).
- [ ] Write the page from [`TEMPLATE.md`](../../../teardowns/TEMPLATE.md), including
      `honest_negative_results`, and move the entry in the teardown index from candidates to published.
