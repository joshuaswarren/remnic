---
"@remnic/core": patch
---

A rebuild now replaces the memory projection only while no other connection has it open. Before, a connection that was open during the replacement could lose its commits, or bring the old content back over the rebuilt file. If the projection stays in use for 30 seconds, the old one is kept and the rebuild is tried again later. A file that cannot be opened at all is replaced after that time. A write that finds the projection locked now waits at most 0.1 seconds instead of 5.

Stability: stable
