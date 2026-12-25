---
"@remnic/core": patch
Stability: stable
---

`transcript --recent` now parses the duration token strictly: the whole token must match `Nh`/`Nm`/`NhNm`, so `1.5h` no longer reads its "5h" tail as 5 hours, and `0h`, `0m`, `90s` or empty input refuse with a named error instead of the `|| 12` fallback silently rewriting the operator's flag into a 12-hour window. The diff also carries the maintenance-phase config block's `Number.isFinite` guards, so `NaN`/`±Infinity` in dreaming and legacy lifecycle fields fall back to their defaults instead of poisoning `Math.min`/`Math.max` clamps.
