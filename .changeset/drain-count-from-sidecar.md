---
"@remnic/core": patch
---

A buffer drain counts the turns left in a session from the claim's `.count` sidecar instead of re-parsing the whole claim after every session. A claim body can be hundreds of MB and each full load put all of it in the heap; the sidecar is used only while it matches the body's size and mtime and no inbox record is waiting, otherwise the claim is loaded as before.

Stability: stable
