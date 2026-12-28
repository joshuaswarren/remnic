---
"@remnic/core": patch
---

Writing access counts no longer reads the whole corpus. The flush now reads only the memories it updates, runs one at a time, and empties its buffer when it starts. Before, each flush read every memory twice, and every recall that finished during a flush started another one, so on a store of about 150,000 memories recalls timed out for about two minutes. Counts from a failed flush are kept for the next one.

Stability: stable
