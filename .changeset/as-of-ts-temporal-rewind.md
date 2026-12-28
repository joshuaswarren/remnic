---
"@remnic/core": patch
---

Stability: stable

Temporal rewind (Workbook #211): optional `as_of_ts` point-in-time filter on recall, search, and timeline queries. Memories whose `created` timestamp is after the anchor are dropped fail-closed (unparseable or missing `created` counts as post-anchor), so checkpoint-replay evals can pin a frozen corpus without future leakage. Independent of the existing `asOf` validity pin; the body field wins over the `?as_of_ts=` query parameter, and malformed values are rejected at the boundary.
