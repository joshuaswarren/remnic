---
"@remnic/core": patch
Stability: stable
---

`transcript --recent` now parses the duration token strictly: the whole token must match `Nh`/`Nm`/`NhNm`, so `1.5h` reads as 1.5 hours instead of its "5h" tail, fractional values like `0.5h` are accepted, and an explicit `0h`/`0m` is honored as a zero-hour lookback. Tokens that cannot be read whole — `90s`, bare numbers, empty input — refuse with a named `Invalid --recent` error instead of the `|| 12` fallback silently rewriting the operator's flag into a 12-hour window. The diff also carries the maintenance-phase config block's `Number.isFinite` guards, so `NaN`/`±Infinity` in dreaming and legacy lifecycle fields fall back to their defaults instead of poisoning `Math.min`/`Math.max` clamps.
