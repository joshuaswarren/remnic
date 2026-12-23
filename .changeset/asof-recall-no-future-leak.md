---
"@remnic/core": patch
---

Stability: stable

Fix future facts leaking into `as_of` recall. The pin filtered memory results, but the user profile, entity hints, knowledge index, verbatim artifacts, transcripts, open questions, and other sections still showed present-day content. A pinned recall now contains only sections that check every row against the pin (memories, event order, verbatim artifacts), and drops search hits whose memory cannot be loaded. Recall without `as_of` is unchanged.
