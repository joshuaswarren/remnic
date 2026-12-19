---
"@remnic/core": minor
"@joshuaswarren/openclaw-engram": minor
---

Stability: stable

Flip the proven user-facing memory breakthrough features to default-ON across `@remnic/core` and plugin manifests (all remain explicitly opt-out):
- `correctionCaptureMode`: `"auto"` (instant correction-to-rule promotion on explicit user corrections; set `"off"` to disable)
- `feedbackEnabled`: `true` (enables feedback capture and outcome-driven rule learning; set `false` to disable)
- `recallStateViews`: `true` (living-truth state-aware recall views for change-intent queries; set `false` to disable)
- `contradictionScan.enabled`: `true` (nightly contradiction detection & review queue; set `false` to disable)
- `questionLifecycle.enabled`: `true` with `surfaceLimit: 3` (non-destructive question archival, answered detection, and top-3 high-signal surfacing; set `enabled: false` to disable)
- `commitmentLedgerEnabled`: `true` and `creationMemoryEnabled`: `true` (proactive open-commitment & creation-memory surfacing; set `false` to disable)

Live dogfooding verification (`jarvis-ml` 100k+ memory store & VIP `192.168.3.200:4318`): verified instant correction-to-rule cross-session recall (`## Verified Rules` in ~5ms), historical `asOf` living-truth preservation, LCM schema v4 structured summaries with explicit `fallback_reason`, and non-destructive `questions-sweep` archiving 33,126 stale questions (48 active remaining, exact conservation `48 + 33,126 = 33,174`, top-3 surfacing cap verified live).
