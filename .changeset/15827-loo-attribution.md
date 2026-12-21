---
"@remnic/core": patch
---

Stability: stable

Leave-one-out counterfactual attribution for the recall explain surface (issue #15827): new `runRecallLooAttribution` in `recall-loo-attribution.ts` re-scores the injected memory list once per memory with that memory removed — a drop-each-memory pass in the style of onebadmemory/why.py — and ranks each memory by how much its removal improves the outcome (`scoreDelta`) or changes the answer. The highest-harm entry is named `culpritMemoryIndex`; when no single removal helps, the report says so with an honest null instead of naming a scapegoat. Per-memory scorer failures are recorded as `error` verdicts rather than aborting the pass, and the memory count is bounded (`maxMemories`, default 64) so scorer calls stay at N+1. The scorer is injected, so any host — bench adapter, orchestrator, eval harness — supplies its own answer function and the module never reaches a model itself. `RecallXraySnapshot` can now carry a finished report under `looAttribution` (absent when the pass did not run, so existing snapshots stay byte-stable), `RecallXrayBuilder` gains `setLooAttribution`, and the shared text/markdown X-ray renderer prints a leave-one-out attribution section naming the culprit memory — no live recall runs the pass implicitly.
