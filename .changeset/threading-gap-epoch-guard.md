---
"@remnic/core": patch
Stability: stable
---

Threading's gap check no longer trusts a malformed or epoch (`0`) timestamp: a message whose `created_at` fails to parse — or parses to the Unix epoch — previously sorted as oldest and silently defeated the within-gap merge, so a thread could split or attach out of order. Non-finite and non-positive timestamps now fall back instead of skewing the gap comparison.
