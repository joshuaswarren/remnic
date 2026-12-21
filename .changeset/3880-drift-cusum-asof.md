---
"@remnic/core": patch
"@remnic/cli": patch
"@remnic/plugin-openclaw": patch
"@joshuaswarren/openclaw-engram": patch
---

Stability: stable

Frozen-baseline CUSUM drift alarm and `as_of_ts` rewind for the preference drift scan (Workbook #218/CUSUM + #211 rewind). Rewound scans now keep `superseded` preferences that were still valid at the rewound instant (`isValidAsOf` decides via the `supersededAt` half-open interval) instead of dropping them at the status gate.
