---
"@remnic/core": patch
---

A server builds the content hash index from the whole store once per start, not twice. Two storage objects of the default store each built their own, and the second build ran next to the first recalls. The second one now takes over the first one's result, as long as no memory, key, citation format or index file changed in between. Otherwise it still builds its own.

Stability: stable
