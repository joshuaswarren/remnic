---
"@remnic/core": patch
---

Four costs in the background maintenance passes no longer grow with the square of their input. The results are the same as before.

- The contradiction judge walked the whole batch of pairs to find the pair each verdict belongs to. It now looks the pair up by its key. A batch of 5,000 pairs spent about 4.7 seconds of CPU matching verdicts; it now spends under 0.1.
- Listing entity names rebuilt a copy of every entity id for each 100 files it read. It now builds the copy once per listing. A second listing of 30,000 entity files spent about 2.9 seconds of CPU; it now spends about 1.5.
- The contradiction scan scored every pair of memories that share a common tag, even when the one shared tag could not reach the tag floor. It now skips those pairs. With 20,000 memories that each carry one of ten common tags and one tag of their own, about 20 million pairs were scored and dropped; none are now.
- The governance pass that flags near-duplicate memories scored a memory against every earlier exact copy of itself and normalized that copy's text again each time. It now recognizes a copy without scoring it. For 4,000 exact copies of one memory the pass went from about 20 seconds of CPU to under 1, and for 8,000 rewordings of one memory from about 7 seconds to under half a second.

Stability: stable
