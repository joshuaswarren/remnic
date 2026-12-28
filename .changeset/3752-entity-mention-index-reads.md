---
"@remnic/core": patch
Stability: stable
---

The entity recall section no longer decodes the whole persisted mention index (`state/entity-mention-index.json`) on every recall and rebuild. One parsed copy per store is reused while the file is unchanged, concurrent recalls share a single load, an unchanged rebuild compares a hash instead of re-reading or rewriting the file, and entity equality is hashed per entry instead of serializing the whole array twice. On a 30.5 MB index with characters above U+00FF each avoided decode was a 58.2 MiB string; a rebuild plus concurrent recalls held up to five of those and three 45.4 MiB serializations at once. The persisted file format is unchanged. Refs #3752.
