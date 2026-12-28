---
"@remnic/core": patch
---

Local recall search now normalizes English query and memory text the same way: Unicode NFKC, unified quotes and dashes, Latin accent stripping, case folding, contraction and possessive handling, a cap on letters repeated three or more times, and a closed list of British/American spellings. "colour" finds "color" and the reverse. Text inside double quotes is not normalized: it is searched as a raw phrase. Tokenization used for dedup and stored cue keys is unchanged.

Stability: stable
