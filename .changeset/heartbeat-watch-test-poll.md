---
"@remnic/core": patch
---

Fix flaky heartbeat watch test (#3683): the callback-failure test waited a fixed 100 ms for the debounce warning, which loses the race on loaded runners. It now polls for the warning with a bounded 2 s wait and still asserts exactly one warning.

Stability: stable
