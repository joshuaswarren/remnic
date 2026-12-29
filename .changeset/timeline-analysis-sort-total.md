---
"@remnic/core": patch
---

Stability: stable

Timeline analysis observation sort is now a total comparator: a stored snapshot whose `capturedAtUtc` does not parse made `Date.parse(a) - Date.parse(b)` produce NaN inside `sortObservations`, and NaN is not a valid comparator result — batch membership then depended on the engine's sort order instead of the data. Malformed timestamps now sort last, deterministically, on the contentHash/id tie-breakers (matching the unparseable-last convention used elsewhere), while parseable instants stay chronological; `evidenceKeyOf` already kept the raw string for such rows, so analysis payloads are byte-identical across input orderings.
