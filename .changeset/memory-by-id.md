---
"@remnic/core": patch
---

Reading or changing one memory by its id no longer reads the whole store. The path now comes from the memory projection, or from the file name for a memory written or moved since the projection was built. A full read remains only for a file that is not named after its id, or an id that does not exist. On a store with 153,898 memories, one uncached lookup took 54 seconds before, and takes between 2 milliseconds and 5 seconds now, depending on what the disk has cached.

Stability: stable
