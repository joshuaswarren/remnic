# Contradiction Review

Nightly scan that detects semantically contradictory memory pairs and queues them for user resolution.

## Overview

Write-time temporal supersession (issue #448) only catches contradictions when both facts share a `structuredAttributes` supersession key on the same `entityRef`. Facts that contradict semantically without colliding on a normalized key remain co-active.

The contradiction scan closes this gap by:

1. **Pairing** active memories with similar content (shared entity refs or overlapping topic tokens). Entity refs pair by their trimmed value — `"Alice"` and `"Alice  "` are one entity, and a ref that is empty after trimming is no ref at all, the same rule the walk's `shareEntityRef` check applies. A pair whose trimmed refs match is entity-paired and never re-walked by the topic pass.
2. **Judging** each pair with an LLM-as-judge classifier
3. **Queuing** contradicting pairs for user review
4. **Resolving** through existing temporal-supersession machinery

## Configuration

```json
{
  "contradictionScan": {
    "enabled": true,
    "similarityFloor": 0.82,
    "topicOverlapFloor": 0.4,
    "maxPairsPerRun": 500,
    "cooldownDays": 14,
    "autoMergeDuplicates": false
  }
}
```

| Property | Default | Description |
|----------|---------|-------------|
| `enabled` | `true` | Master switch for contradiction scanning (enabled by default; set `false` to stop future scans — also disable any previously registered review cron job). |
| `similarityFloor` | `0.82` | Embedding cosine similarity threshold for candidate pair generation |
| `topicOverlapFloor` | `0.4` | Minimum Jaccard overlap of topic tokens for unstructured pairs |
| `maxPairsPerRun` | `500` | Cap on pairs evaluated per cron run |
| `cooldownDays` | `14` | Days before re-evaluating a pair judged independent/both-valid. `0` disables cooldown. |
| `autoMergeDuplicates` | `false` | Auto-flag pairs judged "duplicates" for dedup (still needs user approval) |

## Which pairs a run judges

A run judges up to `maxPairsPerRun` pairs. It sends them to the model 20 at a time, and fewer when the memories are long. Of a memory longer than 8,000 characters the judge reads the first 8,000. A run leaves out:

- a pair inside its cooldown or deferral, unless one of its two memories has changed;
- a pair with a final answer: `keep-a`, `keep-b` or `merge`, and `keep`, `supersede` or `archive` on a preference-drift item. A final answer stands when a memory changes later;
- a pair whose verdict is still waiting in the review queue, until one of its two memories changes.

A pair no model classified, because the model did not reply or its reply left the pair out, is queued as `needs-user` with confidence 0 and a rationale that says so. It is judged again on the next run. One case is not queued this way: a verdict that waits in the queue from before the queue stored content hashes keeps its place until a model reaches a new verdict.

## Surfaces

### CLI (hosted)

Contradiction review ships on the OpenClaw-hosted CLI. (Do not confuse it with
the standalone `remnic review` command, which drives the separate memory
*suggestion* queue with `list|approve|dismiss|flag`.)

```bash
# List unresolved contradictions
openclaw engram review list
openclaw engram review list --filter contradicts --namespace work

# Show a specific pair
openclaw engram review show <pairId>

# Resolve a pair
openclaw engram review resolve <pairId> --verb keep-a
openclaw engram review resolve <pairId> --verb both-valid

# Run an on-demand scan
openclaw engram review scan
```

Valid verbs:
- `keep-a` — Supersede memory B, keep A
- `keep-b` — Supersede memory A, keep B
- `merge` — Create merged memory, supersede both
- `both-valid` — Mark as reviewed; apply cooldown
- `needs-more-context` — Defer; short cooldown

### HTTP

```
GET  /engram/v1/review/contradictions?filter=contradicts&limit=20
GET  /engram/v1/review/contradictions/:pairId
POST /engram/v1/review/resolve  { pairId, verb }
POST /engram/v1/contradiction-scan  { namespace? }
```

### MCP tools

- `remnic.review_list` / `engram.review_list` — List review items
- `remnic.review_resolve` / `engram.review_resolve` — Resolve a pair
- `remnic.contradiction_scan_run` / `engram.contradiction_scan_run` — Run an on-demand scan

## Cron

The nightly cron (`engram-contradiction-scan`) runs at 3:37 AM by default. It's registered alongside the other governance crons in `maintenance/memory-governance-cron.ts`.

## Architecture

```
packages/remnic-core/src/contradiction/
  contradiction-scan.ts    — Pair generator + scan driver
  contradiction-judge.ts   — LLM-as-judge classifier
  contradiction-review.ts  — Review queue storage
  resolution.ts            — Resolution verb executor
```

All resolution verbs delegate to `temporal-supersession.ts` — the contradiction module does not reimplement supersession logic.
