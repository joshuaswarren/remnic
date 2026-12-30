# Advanced retrieval

Remnic's retrieval pipeline can optionally do extra work at recall time to improve relevance.

These features are **disabled by default** to keep latency low and avoid new failure modes — except the feedback loop, which has been on by default since #3854 (opt out with `feedbackEnabled: false`).

## Features

### Heuristic query expansion (no LLM)

Config:
- `queryExpansionEnabled` (default `false`)
- `queryExpansionMaxQueries` (default `4`)
- `queryExpansionMinTokenLen` (default `3`)

Behavior:
- Runs the original query plus a few deterministic expansions derived from salient tokens.
- Merges and de-dupes results by memory path.

### LLM re-ranking (optional)

Config:
- `rerankEnabled` (default `false`)
- `rerankProvider` (default `"local"`): `"local"`, `"cloud"` or `"lexical"`
- `rerankMaxCandidates` (default `20`)
- `rerankTimeoutMs` (default `8000`)
- `rerankCacheEnabled` (default `true`)
- `rerankCacheTtlMs` (default `3600000`)
- `rerankCloudUrl` (default unset) — required when `rerankProvider` is `"cloud"`
- `rerankCloudModel` (default unset)
- `rerankCloudApiKeyEnv` (default unset) — env var NAME holding the bearer token

Behavior:
- Sends up to 8 candidates (a number and the first 64 characters of each snippet) to a short ranking prompt.
- **Fail-open**: on timeout/error, keeps the original ordering.
- Recommended: `rerankProvider: "local"` so this never forces cloud calls.
- `rerankProvider: "cloud"` sends the whole candidate batch in one `POST` to `rerankCloudUrl`, which must serve a Jina/Cohere-compatible `/v1/rerank` cross-encoder API (`{model?, query, documents, top_n}` → `{results: [{index, relevance_score}]}`). Native TEI speaks a different dialect (`{query, texts}` → `[{index, score}]`), so a native TEI endpoint needs a compatibility adapter in front that translates to the `{documents}`/`relevance_score` shape. The request timeout is capped at `min(rerankTimeoutMs, 2500)`; a non-2xx response, network error, or malformed payload is a debug-logged fail-open that keeps the pre-rerank order.

#### In-process re-ranking (`rerankProvider: "lexical"`)

Reorders the candidates by how much of the query each snippet covers, blended with the order
retrieval gave. No model and no network call, so it cannot stall a recall: about 1 ms for 20
candidates. `rerankTimeoutMs` and the rerank cache do not apply.

Measured on LoCoMo's labelled evidence turns, conversations 6-10 (the ranker's weight was tuned on
1-5), with the same 20 candidates before and after:

| Candidates from | Questions | Right memory first | Recall@5 |
|---|---|---|---|
| FTS5 (BM25) | 776 | 27.3% -> 33.1% | 46.3% -> 48.2% |
| FTS5 and vectors, fused | 775 | 30.1% -> 34.8% | 48.6% -> 51.8% |

- It is better on average, not on every question: on the fused pool it corrected the first result 73
  times and broke it 36 times.
- It matches words, with English inflections folded. A paraphrase that shares no word with the query
  gets no lift, and other languages get exact word matches only.
- Against `"local"` with Qwen3-1.7B, on 78 of the held-out questions: both put the right memory first
  for 44.9% (41.0% without re-ranking). The model needed seconds per recall on a CPU.
- Reproduce the FTS5 row with `packages/remnic-core/scripts/bench-lexical-rerank.ts`. The fused row used
  bge-small-en-v1.5 vectors and reciprocal rank fusion.

### Embedding-fallback ANN index (opt-in)

- `embeddingAnnIndexEnabled` (default `false`): serves `EmbeddingFallback.search()` through a lazily built, per-index-generation in-memory HNSW graph instead of the O(N) exact cosine scan. ANN candidates are oversampled and rescored with the exact cosine function and path-prefix filters, so the results it returns are ordered as the exact scan would order them. The approximate search can still miss a true top result ([measured](teardowns/hnsw-recall/README.md)); only a query whose post-filter candidate set comes back short falls back to the exact scan.

### Feedback loop (thumbs up/down)

Config:
- `feedbackEnabled` (default `true` since #3854; opt out with `feedbackEnabled: false`)

Tool:
- `memory_feedback` with params:
  - `memoryId`: filename without `.md`
  - `vote`: `up` or `down`
  - `note`: optional

Storage:
- Stored locally at `memoryDir/state/relevance.json`
- Applied as a small score bias during retrieval (bounded; never a hard filter).

### Negative examples (retrieved-but-not-useful)

Config:
- `negativeExamplesEnabled` (default `false`)
- `negativeExamplesPenaltyPerHit` (default `0.05`)
- `negativeExamplesPenaltyCap` (default `0.25`)

Tools:
- `memory_last_recall`: returns the last recalled memory IDs for a session (or most recent).
- `memory_feedback_last_recall`: batch-mark recalled memory IDs as "not useful" (negative examples).

Storage:
- Negative examples are stored locally at `memoryDir/state/negative_examples.json`.
- Last recall snapshots are stored at `memoryDir/state/last_recall.json`.
- A lightweight, append-only impression log is written to `memoryDir/state/recall_impressions.jsonl`.

Behavior:
- Negative examples apply a **small, bounded penalty** during ranking (soft bias only).
- Safe default: the batch tool requires explicit IDs (or a `usefulMemoryIds` allowlist + `autoMarkOthersNotUseful=true`) to avoid accidental mass-negative marking.

### Procedural memory (optional)

When **`procedural.enabled`** is true, Remnic can inject a short **“Relevant procedures”** section at recall time for prompts that look like **task initiation** (for example deploy, ship, or open a PR), using active `category: procedure` files under `procedures/`. This path is separate from QMD hybrid search and from `memoryKind: procedural` dream-surface filtering.

See [Procedural memory](./procedural-memory.md) for configuration, mining, and the `procedural-recall` benchmark.

### Direct-answer retrieval tier (issue #518)

> **Status (current release): opt-in observation mode.** The direct-answer tier annotates `LastRecallSnapshot.tierExplain` without short-circuiting the QMD path when `recallDirectAnswerEnabled: true` is configured.

Behavior: when **`recallDirectAnswerEnabled`** is true, Remnic runs a lightweight eligibility gate alongside QMD to decide whether a single validated memory can answer the query. The current release records *which tier would have served the query* onto the caller's last-recall snapshot so CLI / HTTP / MCP surfaces can surface the decision. A later slice will flip the short-circuit bit and return the direct-answer winner before QMD runs.

What exists today:

- `packages/remnic-core/src/direct-answer.ts` — pure eligibility function (`isDirectAnswerEligible`) exercised by unit tests.
- `packages/remnic-core/src/direct-answer-wiring.ts` — `tryDirectAnswer(...)` source-agnostic binding, invoked by the recall orchestrator (`orchestration/recall-introspection.ts`) in observation mode: it annotates the tier decision when `recallDirectAnswerEnabled` is true and does not yet short-circuit the QMD path.
- The five `recallDirectAnswer*` config keys below (parsed and validated; `recallDirectAnswerEnabled: false` disables observation-mode annotations).

A dedicated `retrieval-direct-answer` bench fixture is planned but not yet in-tree.

Eligibility ladder (in order, unchanged between observation and short-circuit modes):

1. `config.recallDirectAnswerEnabled === false` → reason `disabled`
2. Query normalizes to zero searchable tokens → reason `empty-query`
3. No candidate memories → reason `no-candidates`
4. Hard filters drop all candidates (status ≠ active, not `trusted` zone, ineligible taxonomy bucket, importance below floor AND not `user_confirmed`, entity-ref hint mismatch) → reason `no-eligible-candidates`
5. Token-overlap floor drops all survivors → reason `below-token-overlap-floor`
6. Top two candidates within `recallDirectAnswerAmbiguityMargin` of each other → reason `ambiguous`
7. Otherwise → reason `eligible`, winner annotated on the snapshot

Config keys:

- `recallDirectAnswerEnabled` (default `false`) — master switch; set to `true` to opt in to observation mode
- `recallDirectAnswerTokenOverlapFloor` (default `0.55`, `0` to disable the gate)
- `recallDirectAnswerImportanceFloor` (default `0.7`, `0` to disable the gate)
- `recallDirectAnswerAmbiguityMargin` (default `0.15`)
- `recallDirectAnswerEligibleTaxonomyBuckets` (default `["decisions","principles","conventions","runbooks","entities"]`)

See [Retrieval explain](./retrieval-explain.md) for the shape of the tier annotation and the shipped CLI / HTTP / MCP surfaces that expose it.

### Confidence gate and abstention

`recallConfidenceGateEnabled` (default `false`) turns on two checks:

- **Search score:** recall injects no memories when the best match scores below
  `recallConfidenceGateThreshold`.
- **Calibrated confidence:** each memory's stated confidence is adjusted by its
  recorded outcomes: `(2 × confidence + successes) / (2 + successes + failures)`.
  Recall drops a memory whose result is below 0.4. If every match is dropped, the
  context says that the answer is unknown unless other context answers it. A dropped
  memory also adds no source episode, contradiction alert or entity context, and a
  saved contradiction pair is shown only when both memories are stored and pass. Entity
  hints follow the same rule through the memories linked to the entity: when all of
  them are dropped, the hint shows no claims. Matching native documents then appear
  only in their own section. An entity with no linked memories is unchanged.

The confidence check covers recalled memories and the sections named above. Sections
that read stored content on their own do not apply it: open commitments, procedures,
verbatim artifacts, the user profile and the knowledge index.

To measure calibration, score labeled answers with `expectedCalibrationError` from
`@remnic/bench`. A score of 0 means that stated confidence matches accuracy.

## Example: enable local-only re-ranking

In `openclaw.json`:

```json
{
  "plugins": {
    "entries": {
      "openclaw-engram": {
        "config": {
          "rerankEnabled": true,
          "rerankProvider": "local",
          "rerankMaxCandidates": 20,
          "rerankTimeoutMs": 8000
        }
      }
    }
  }
}
```

## Debugging slow calls (metadata-only)

Config:
- `slowLogEnabled` (default `false`)
- `slowLogThresholdMs` (default `30000`)

When enabled, Remnic logs warnings like:
- `SLOW local LLM: op=rerank durationMs=...`
- `SLOW QMD query: durationMs=...`

These logs never include user content.
