---
"@joshuaswarren/openclaw-engram": minor
"@remnic/cli": minor
"@remnic/core": minor
"@remnic/plugin-openclaw": minor
---

Support patched `@tobilu/qmd` v2.9.0 with an idempotent autopatcher (Joshua #15477, #15514).

`QMD_SUPPORTED_VERSION` moves to 2.9.0 — upstream tobi/qmd tag `v2.9.0` plus Remnic's three patches (stdio stdout JSON-RPC, `QMD_VRAM_PADDING_MB`, rerank abort + test mocks), never the stock npm tarball. A new `qmd-patched-build` module probes the installed build across npm-symlink, wrapper-script, and direct-bin layouts, verifies the three patch markers in `dist/llm.js`, and builds the pinned tag + patches + `npm pack` + global install when markers are missing. `maybeAutoUpgradeQmd` routes supported-version upgrades through it, `engram qmd status|patch` and `remnic qmd status|patch` expose it, doctor gains a `qmd_patched_build` check, setup reports `qmd.patchedBuild`, and postinstall runs `qmd-autopatch.mjs` so fresh installs and 2.8.3 upgrades self-heal. The Dockerfile fetches the pinned tag commit and applies the 2.9.0 patches; `docs/qmd-2.9.0.md` documents the flow.

Stability: stable
