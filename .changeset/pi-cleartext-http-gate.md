---
"@remnic/plugin-pi": major
Stability: stable
---

**Breaking (intentional):** hosts configured with a remote plain-`http://` daemon URL must migrate BEFORE upgrading — switch `remnicDaemonUrl`/`REMNIC_DAEMON_URL` to `https://` or a loopback address, or explicitly set `REMNIC_MCP_ALLOW_CLEARTEXT_HTTP=1` on the host. Upgrading without migrating makes the Pi/omp extension fail to load (fail-closed); the connector token never travels cleartext. Released as major so `latest` upgrades are deliberate.

Apply the AGY/Devin transport safeguard to the Pi/omp connector: `loadConfig` refuses a plain `http://` daemon URL that points at a non-loopback host, because the connector token would travel cleartext. Loopback and `https://` URLs are unchanged; trusted-network installs can opt in with `REMNIC_MCP_ALLOW_CLEARTEXT_HTTP=1` (warns on stderr and proceeds). Mirrors #3456 (plugin-agy) and #3438 (plugin-devin).

The client also fails closed on daemon redirects (`redirect: "error"`), so a redirect — including an https -> http downgrade or a bounce to another host — can never carry the bearer token.
