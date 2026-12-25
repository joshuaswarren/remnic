---
"@remnic/core": patch
---

Stability: stable

Warm the caches the first recall needs during startup. Consolidated preferences, rules, procedures, the saved entity index and the corpus language are now loaded in the background after the corpus cache is warm. Before, the first recall loaded them while the caller waited, and a first recall more than 60 seconds after startup re-read every memory file.
