---
"@remnic/core": patch
---

Keep recall fast while a `qmd update`/`embed` subprocess mutates the index: searches now degrade to the lex-only plan and clamp to a 3s daemon budget during in-flight index mutations instead of parking on the 60s daemon timeout behind QMD's serialized store lock.

Stability: stable
