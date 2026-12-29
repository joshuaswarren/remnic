---
"@remnic/core": minor
---

Wire the cross-repo fuzzy watercooler discovery into the live agent recall path (G19): the new `watercoolerRecallEnabled` config flag (default off) runs the cross-project discovery on every agent recall, so a plain agent query — no per-call `watercooler: true` — surfaces adjacent-repo records, each still carrying its source repo slug. The per-call opt-in (G27) is unchanged, a deployment that never sets the flag keeps byte-identical behavior, and a wired recall is never served from the shared HTTP response cache because the discovery is computed under the caller's own token. The staging harness now provisions the wired shape and records the proof as `agent-recall-adjacent-repo` plus an `agentQuery` block in the G19 verification artifact: a plain agent query against the seeded multi-repo index must answer HTTP 200 inside the 1 s budget with at least one verified adjacent-repo member and a source repo slug on every surfaced record.

Stability: stable
