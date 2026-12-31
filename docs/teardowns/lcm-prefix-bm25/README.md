# Teardown #10 candidate: does the scoped LCM search stop ranking archive-wide hits?

> Selected 2026-12-30. This is a scaffold, not a published teardown.
> [Teardown index](../../../teardowns/README.md)

| Field | Choice |
| --- | --- |
| Source PR | [#4280](https://github.com/joshuaswarren/remnic/pull/4280), merged 2026-12-30 as [`1bdf8ebbb`](https://github.com/joshuaswarren/remnic/commit/1bdf8ebbb5f4ec79d5e554c82fd941f2315c9527) |
| Kernel | `ftsTopHits` in [`archive.ts`](../../../packages/remnic-core/src/lcm/archive.ts), the statement behind `LcmArchive.search` and `searchWithContent`: a prefix-scoped query binds the session filter into the one MATCH statement and explicitly scores only in-scope rows, instead of consuming the archive-wide native-`rank` order until enough scoped rows survive |
| Baseline | The pre-#4280 dispatch, reimplemented in [`bench.mts`](./bench.mts): native `rank` for archive and prefix scopes, with the already-optimized scoped explicit-BM25 statement for an exact session |
| Fixed dependencies | Node 22.13.0, pnpm 10.32.1, better-sqlite3 12.11.1, pinned in [`receipt.json`](./receipt.json) and the lockfile |
| Target hardware | One CPU process on Node, no GPU |
| Receipt | [`receipt.json`](./receipt.json), schema v2 with five measured rows. [`SHA256SUMS`](./SHA256SUMS) pins its bytes |

## Question

LCM history search narrows a query to one session or a session prefix, and #4280 changed
what the prefix path costs. Before it, the prefix-scoped statement consumed FTS5's native
`rank` order over the archive-wide MATCH cursor while the session predicate filtered rows;
its `LIMIT` could stop once enough scoped rows survived. After it, the same statement
scores only the rows inside the scope, keeping global BM25 statistics and rowid tie order.
Archive search still uses native `rank`; exact-session search already used the scoped
explicit-BM25 shape, so those scopes are controls. The PR checked the new statement's plan
against plain MATCH over 8,195 messages and timed paired 32k-message runs at about 3x
faster for selective prefixes, with parity checks on both passes.

What #4280 does not report: how the candidate-row saving scales with the scope's
selectivity, how far below the archive-wide upper bound the old native-`rank` cursor stops
at each selectivity, and whether top-k and tie order stay identical as the scope widens.
A wide prefix and a broad query can leave little to skip; a narrow one can change which
ties survive.

## The one ablation

Change only the session scope: the archive, a one-hex-digit prefix (16 of 256 sessions),
a second one-digit prefix, a two-digit prefix (one session), and one exact session id.
The same 20 seeded queries run in every scope, over a synthetic archive of 32,768 messages
in 256 sessions — the size #4280 timed. The bench counts work instead of timing it:

- `archiveMatchRows`: rows the original user query's MATCH cursor yields archive-wide,
  summed over the 20 queries.
- `scopedMatchRows`: original-query rows that survive the session scope, summed the same way.
- `candidateRowsBeforeUpperBound` / `candidateRowsAfterUpperBound`: the candidate rows in
  each statement's rank input, summed over the first-pass and expansion-pass MATCH cursors
  and counted with COUNT queries over the same archive. For a native-`rank` statement this
  is an archive-wide worst-case upper bound, not a measured scan count: FTS5 owns the rank
  order, and `LIMIT` can stop once enough rows survive the session filter. For the scoped
  explicit-BM25 statement it is the exact input to SQLite's temporary sorter. Reductions in
  these fields are therefore measured candidate-set contraction, not measured reductions in
  rows scanned by the old statement. Before counting, the bench checks the
  `EXPLAIN QUERY PLAN` shape for every statement and fails if native `rank` no longer
  consumes the FTS ordering or explicit BM25 no longer uses SQLite's temporary sorter.
- `identicalQueries`: queries where both statements return the same top-10 ids in the same
  order, through both passes of the two-pass BM25 expansion.
- `headMoves`: the number of top-10 positions that differ, summed over the scope's queries;
  zero means parity in every compared position. The pinned corpus does exercise ties even
  though the measured rows pin this total at zero:
  a control run with the scoped statement's tie-break reversed from `f.rowid` to
  `f.rowid DESC` leaves `identicalQueries` / `headMoves` at 12/58 for `s-0`, 9/76 for
  `s-3`, and 15/43 for `s-00` (out of 20 queries per scope).

## Receipt schema (v2)

[`receipt.json`](./receipt.json) pins the harness fields and carries one measured row per
scope (`status` is `measured`). [`bench.mts`](./bench.mts) regenerates the same canonical
JSON from the seeded archive; the validator,
[`validate-receipt.mjs`](./validate-receipt.mjs), enforces this structure:

| Field | Meaning |
| --- | --- |
| `schemaVersion` | 2 |
| `teardown` | `lcm-prefix-bm25` |
| `status` | `measured`, with one row per scope |
| `dependencies` | exact pins: node 22.13.0, pnpm 10.32.1, better-sqlite3 12.11.1 |
| `fixedInputs` | seed 20261230; 32,768 messages; 256 sessions; the five session scopes; 20 queries per scope; top-10; 4 second-pass seed hits, the value of `FTS_BM25_TWO_PASS_SEED_HITS` in [`fts-bm25-two-pass.ts`](../../../packages/remnic-core/src/lcm/fts-bm25-two-pass.ts) |
| `rows` | one row per scope when measured: `sessionScope`, `archiveMatchRows`, `scopedMatchRows`, `candidateRowsBeforeUpperBound`, `candidateRowsAfterUpperBound`, `identicalQueries`, `headMoves`, `queries` |

The file is byte-pinned in canonical formatting (two-space indent, one trailing newline),
so a drifted receipt cannot pass [`SHA256SUMS`](./SHA256SUMS) even when its structure is
valid.

## Run it

From the repository root:

```bash
./docs/teardowns/lcm-prefix-bm25/run.sh
```

The script checks Node and pnpm against the receipt's dependency pins — at least the pin
locally, exactly the pin in CI — confirms both the lockfile and the installed package carry
the exact better-sqlite3 pin, validates the receipt structure against schema v2, reruns the
counting bench and requires its rows to match the pin, verifies the bytes against
[`SHA256SUMS`](./SHA256SUMS), and prints the receipt. It fails on any mismatch. Tool
checks and the verdict go to stderr, so stdout repeats exactly; CI runs the script twice
on every pull request, through the generic gate
([`check-teardown-scripts.mjs`](../../../scripts/check-teardown-scripts.mjs)) and a
dedicated receipt job in [`teardown-scripts.yml`](../../../.github/workflows/teardown-scripts.yml)
that installs the pinned workspace dependencies first. The structure check alone:

```bash
node docs/teardowns/lcm-prefix-bm25/validate-receipt.mjs
```

## Before publishing

- [x] Write `bench.mts`: build the synthetic archive with better-sqlite3 from seed
      20261230, run both statements for the five scopes and the 20 queries, and print the
      receipt JSON with one row per scope.
- [x] Recapture the pin in the same pull request, writing beside the receipt and moving
      over it only when the bench succeeds (a bare redirect truncates the pin before the
      bench starts):

      ```bash
      node --import tsx docs/teardowns/lcm-prefix-bm25/bench.mts \
        > docs/teardowns/lcm-prefix-bm25/receipt.json.next \
        && mv docs/teardowns/lcm-prefix-bm25/receipt.json.next docs/teardowns/lcm-prefix-bm25/receipt.json
      ```

      then refresh [`SHA256SUMS`](./SHA256SUMS). The pinned Node 22.13.0 does not strip
      `.mts` types without the loader, so `bench.mts` runs through `node --import tsx`
      like the sibling teardowns.
- [x] Extend [`run.sh`](./run.sh) to execute `bench.mts` between the structure validation
      and the byte check, so the counts are CI-pinned the day they land.
- [ ] Capture `EXPLAIN QUERY PLAN` for both statements in a reviewable artifact, and add
      scanned-row instrumentation or a tighter bound for the old native-`rank` cursor; the
      current before count is a worst-case candidate-row upper bound, not a measured scan count.
- [ ] Run a real message archive from a public dataset. Real session-id prefixes and query
      frequencies are not uniform, and the match counts follow them.
- [ ] Time both statements on an idle machine as a secondary check, with the scope as the
      only variable. #4280 reports about 3x for selective prefixes.
- [ ] Write the page from [`TEMPLATE.md`](../../../teardowns/TEMPLATE.md), including
      `honest_negative_results`, and add it to the index.
