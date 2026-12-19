---
"@remnic/core": minor
"@joshuaswarren/openclaw-engram": minor
---

Stability: stable

Flip six proven user-facing memory breakthrough features to default-ON across `@remnic/core` and plugin manifests (all remain explicitly opt-out via `false` / `"off"` / `enabled: false`, verified by `npm run check-config-contract` §33 zero-disable checks):

- `correctionCaptureMode`: `"auto"` (instant correction-to-rule promotion on explicit user corrections; set `"off"` to disable)
- `feedbackEnabled`: `true` (enables feedback capture and outcome-driven rule learning; set `false` to disable)
- `recallStateViews`: `true` (living-truth state-aware recall views for change-intent queries; set `false` to disable)
- `contradictionScan.enabled`: `true` (nightly contradiction detection & review queue; set `false` to disable)
- `commitmentLedgerEnabled`: `true` and `creationMemoryEnabled`: `true` (proactive open-commitment & creation-memory surfacing; set `false` to disable)

### Graduation Criteria & Evidence (resolving `UNDECIDED` entries in `scripts/flag-graduation.json`)
- **`feedbackEnabled` (issue #3032, PR #3848):** Criterion: negative feedback and failure outcomes promote durable behavioral rules immediately without corrupting cold-tier lookups or breaking opt-out (`false`/`"false"`/`0`). Evidence: PR #3848 merged (`60d7b16dd`), live production `/engram/v1/memories/outcome` + cross-session `## Verified Rules` recall verified on a 100k+ memory store (~5ms rule retrieval), 529/529 unit tests pass, zero-disable contract clean.
- **`creationMemoryEnabled` (issue #3032, PR #3851):** Criterion: enables the creation-memory foundation (the prerequisite capability gate required by `resolveCreationMemoryCapabilities` for `commitmentLedger` and work-product ledger storage) without activating work-product recall injection (`workProductRecallEnabled` remains default-OFF) or breaking explicit `false`/`"false"`/`0` opt-out. Evidence: `packages/remnic-core/src/capabilities.test.ts` and `tests/work-product-ledger.test.ts` pass, `tests/work-product-recall.test.ts` confirms recall injection remains gated by `workProductRecallEnabled`, and live 100k+ store operation runs cleanly with `creationMemoryEnabled: true`.
- **`commitmentLedgerEnabled` (issue #3032, PR #3851, PR #3853):** Criterion: active open commitments surface within the top-3 proactive recall budget without full-corpus scans, ciphertext leaks, or opt-out regressions. Evidence: PR #3851 merged (`ca6893a6e`), bounded category-dir I/O hardened in PR #3853, live production recall verified top-3 `## Proactive Signals` commitments on a 100k+ memory store within the 8,000-char recall budget, `tests/commitment-ledger.test.ts` passes, zero-disable contract clean.
- **`questionLifecycle` (issue #3847, PR #3849):** Retained default-OFF in `scripts/flag-graduation.json` pending completion of its 14-day soak criterion in live production.
