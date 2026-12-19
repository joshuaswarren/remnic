---
"@remnic/core": minor
"@joshuaswarren/openclaw-engram": minor
---

Stability: stable

Flip six proven user-facing memory breakthrough features to default-ON across `@remnic/core` and plugin manifests (all remain explicitly opt-out via `false` / `"off"` / `enabled: false`, verified by `npm run check-config-contract` §33 zero-disable checks):

- `correctionCaptureMode`: `"auto"` (instant correction-to-rule promotion on explicit user corrections; set `"off"` to disable)
- `feedbackEnabled`: `true` (enables feedback capture; set `false` to disable feedback capture — outcome-driven rule learning is controlled separately by `correctionCaptureMode`)
- `recallStateViews`: `true` (living-truth state-aware recall views for change-intent queries; set `false` to disable)
- `contradictionScan.enabled`: `true` (nightly contradiction detection & review queue; set `false` to disable)
- `commitmentLedgerEnabled`: `true` and `creationMemoryEnabled`: `true` (proactive open-commitment & creation-memory surfacing; set `false` to disable)

### Graduation Criteria & Evidence (resolving `UNDECIDED` entries in `scripts/flag-graduation.json`)
- **`feedbackEnabled` (issue #3032, PR #3848):** Criterion: negative feedback and failure outcomes promote durable behavioral rules immediately without corrupting cold-tier lookups or breaking opt-out (`false`/`"false"`/`0`). Evidence: PR #3848 merged (`60d7b16dd`), live production `/engram/v1/memories/outcome` + cross-session `## Verified Rules` recall verified on a 100k+ memory store (~5ms rule retrieval), 529/529 unit tests pass, zero-disable contract clean.
- **`creationMemoryEnabled` (issue #3032, PR #3851):** Criterion: enables the creation-memory foundation (the prerequisite capability gate required by `resolveCreationMemoryCapabilities` for `commitmentLedger` and work-product ledger storage) without activating work-product recall injection (`workProductRecallEnabled` remains default-OFF) or breaking explicit `false`/`"false"`/`0` opt-out. Evidence: `packages/remnic-core/src/capabilities.test.ts` and `tests/work-product-ledger.test.ts` pass, `tests/work-product-recall.test.ts` confirms recall injection remains gated by `workProductRecallEnabled`, and live 100k+ store operation runs cleanly with `creationMemoryEnabled: true`.
- **`commitmentLedgerEnabled` (issue #3032, PR #3851, PR #3853):** Criterion: active open commitments surface within the top-3 proactive recall budget without full-corpus scans, ciphertext leaks, or opt-out regressions. Evidence: PR #3851 merged (`ca6893a6e`), bounded category-dir I/O hardened in PR #3853, live production recall verified top-3 `## Proactive Signals` commitments on a 100k+ memory store within the 8,000-char recall budget, `tests/commitment-ledger.test.ts` passes, zero-disable contract clean.
- **`questionLifecycle` (issue #3847, PR #3849):** Retained default-OFF in `scripts/flag-graduation.json` pending completion of its 14-day soak criterion in live production.
- **`contradictionScan.enabled` (issue #520, PR #3850):** Graduating out of initial default-off rollout (rule 48) per repository owner release directive with full opt-out preserved (`contradictionScan: { enabled: false }` or non-object/null inputs fail closed). Evidence: 98/98 contradiction unit tests pass (cooldown, namespace scoping, deferral, terminal resolution safety, fail-closed parsing), `asOf` historical queries suppress live alerts, and live production daemon runs with `contradictionScan.enabled: true` without recall regressions.
- **`correctionCaptureMode` (issue #1581, PR #3848):** Graduating from `"off"` to `"auto"` (opt-out `"off"` or `null`). Evidence: PR #3848 merged (`60d7b16dd`), instant rule promoter tests + passive correction tests pass, live production promotion & cross-session recall verified.
- **`recallStateViews` (issue #1952, PR #3850):** Graduating from `false` to `true` (opt-out `false` / `0` / `"false"`). Evidence: PR #3850 merged (`3542b327f`), full state-view unit suite (config, zero-diff, pipeline, widen, cron-intent, call) passes, live `asOf` historical queries verified.
