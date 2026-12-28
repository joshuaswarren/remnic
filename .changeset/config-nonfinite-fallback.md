---
"@remnic/core": patch
---

Stability: stable

`parseConfig` now treats non-finite numbers the same as absent values in the dreaming/maintenance-phase and legacy lifecycle threshold blocks: `NaN` and `±Infinity` pass `typeof === "number"` but then slip past `Math.min`/`Math.max` clamps (NaN comparisons are all false) and poison the effective config, while `Infinity` produced `Math.floor(Infinity)` values that defeat interval math downstream. Every affected field now requires `Number.isFinite` before it can override its default.
