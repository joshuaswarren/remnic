---
"@remnic/core": patch
---

Stability: stable

The capture buffer keeps a turn's text and source and no longer keeps its raw payload (`rawContent`, `parts`), so the size limit is spent on turns that extraction can read. Turns saved by an older version lose the payload when they are loaded. A memory's `sources` entry can now name the `model` that wrote the quoted turn, or the `tool` that printed it, as the client reported it.
