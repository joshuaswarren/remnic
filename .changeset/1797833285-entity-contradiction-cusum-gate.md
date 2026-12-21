---
"@remnic/core": patch
---

Stability: stable

Entity-contradiction supersession is now gated by a per-entity alarm-guarded frozen-baseline CUSUM (Workbook #218): each contradiction verdict feeds a persisted per-entity accumulator (`state/entity-contradiction-cusum.json`), and `supersedes` / deferred auto-resolve fire only once the accumulated signal alarms. A single marginal judge verdict can no longer retire a settled fact, while persistent contradiction still reliably triggers re-evaluation. Tune via `contradictionCusum` (`enabled`, `baselineAlpha`, `slack`, `alarm`).
