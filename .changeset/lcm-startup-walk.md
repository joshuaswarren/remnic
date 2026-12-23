---
"@remnic/core": patch
---

The server no longer freezes after a restart while LCM looks for sessions that still need summaries. The search used to read the whole message index in one statement: 187 s on a 25 GB archive. It now jumps from session to session, runs in the background and lets requests run after every session. The same sessions are resumed.

Stability: stable
