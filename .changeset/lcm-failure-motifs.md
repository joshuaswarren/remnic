---
"@remnic/core": minor
---

`@remnic/core/lcm` can export the tool failures that keep coming back, as JSON lines an eval miner can read.

`collectFailureMotifs` groups failed tool results in the LCM archive by tool and error message, and keeps the ones seen at least 3 times in at least 2 sessions. `formatFailureMotifs` writes them out. Only common error words, known error codes and tool names leave the archive. Everything else, including secrets, paths, addresses and names, becomes `<*>`.

Stability: stable
