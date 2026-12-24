---
"@remnic/core": patch
---

A continuity incident now reads back every field as it was written when the text contains markdown headings. A line starting with `## ` inside a symptom, cause, fix, verification or rule used to end that field on read, and a line such as `## Fix Applied` inside the symptom was read as the incident's fix; closing the incident then saved the shortened text for good. Such lines are stored with a leading backslash, which markdown shows as the literal `## `, and restored on read. Incident files written earlier read the same as before.

Stability: stable
