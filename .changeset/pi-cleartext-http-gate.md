---
"@remnic/plugin-pi": patch
Stability: stable
---

Apply the AGY/Devin transport safeguard to the Pi/omp connector: `loadConfig` refuses a plain `http://` daemon URL that points at a non-loopback host, because the connector token would travel cleartext. Loopback and `https://` URLs are unchanged; trusted-network installs can opt in with `REMNIC_MCP_ALLOW_CLEARTEXT_HTTP=1` (warns on stderr and proceeds). Mirrors #3456 (plugin-agy) and #3438 (plugin-devin).
