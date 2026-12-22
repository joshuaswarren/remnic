---
"@remnic/core": minor
"@remnic/bench": minor
---

Stability: stable

Key-before-value standing-memory layout lint + paired Forward-vs-Reversed NIAH benchmark (Workbook #239, Meta BCA arXiv:2612.22625v1).

- `@remnic/core` gains `key-before-value-layout.ts`: `lintKeyBeforeValueLayout` checks that every tracked entry's key precedes its value on a single line of a standing-recall surface, flagging `value-before-key`, `missing-key`, `missing-value`, and `absent` placements; `renderKeyBeforeValueLine` emits the canonical `- <key>: <value>` line; `assertKeyBeforeValueLayout`/`KeyBeforeValueLayoutError` give hosts a typed refusal that enumerates every violation.
- `@remnic/bench` gains the `niah-paired` benchmark: each case renders the same standing-block haystack twice and flips only the target needle's clause order (`<key> is <value>` vs `<value> is the <key>`), with byte-identical distractors, so `reversal_gap` measures the retrieval cost of value-before-key layout alone. Aggregates report per-orientation accuracy plus `pairs_forward_only`/`pairs_reversed_only` discordant-pair counts.
