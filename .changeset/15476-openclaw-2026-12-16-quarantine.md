---
"@remnic/core": patch
"@remnic/plugin-openclaw": patch
"@joshuaswarren/openclaw-engram": patch
---

OpenClaw v2026.12.16 compatibility and untrusted-source quarantine (Joshua #15476). Both published OpenClaw packages record `openclaw@2026.12.16` as the build/pluginSdk target and admit it in the reviewed prerelease peer range; `compat.pluginApi` and `install.minHostVersion` keep the single `>=2026.4.1` comparator per issue #1450. All three `openclaw.plugin.json` copies now ship as compact JSON (240,040 bytes, under OpenClaw's 256 KiB manifest cap) with writer scripts emitting the compact form and a regression test guarding the cap. `@remnic/core` adds `remnic security quarantine-untrusted` and `remnic security heal-untrusted-quarantine`: a dry-run-by-default sweep that quarantines active memories ingested from untrusted origins (`tool_output`, `connector:*`, `import:*`, optionally `unknown`) so they cannot auto-inject into high-trust recall, plus a heal that restores only sweep-tagged rows while preserving their untrusted-origin fencing.

Stability: stable
