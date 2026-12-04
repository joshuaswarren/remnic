---
"@remnic/plugin-agy": major
"@remnic/plugin-codex": major
"@remnic/plugin-devin": major
"@remnic/plugin-claude-code": major
Stability: stable
---

**Breaking (intentional):** hosts configured with a remote plain-`http://` daemon URL must migrate BEFORE upgrading — switch `REMNIC_DAEMON_URL` to `https://` or a loopback address, or explicitly set `REMNIC_MCP_ALLOW_CLEARTEXT_HTTP=1` on the host. Upgrading without migrating disables hooks (fail-closed); the bearer token never travels cleartext. Released as major so `latest` upgrades are deliberate.

Two transport-hygiene fixes, mirroring the plugin-pi gate (#3754):

- Install preflight and MCP proxy fatal messages now redact daemon URLs (userinfo masked, query strings dropped) so credentials pasted into `REMNIC_DAEMON_URL` never reach stderr or the JSON-RPC error envelope.
- The shared hook runner no longer warns-and-sends to a non-loopback plain-`http://` daemon: it now fails closed (daemon disabled, hooks no-op with migration guidance) unless `REMNIC_MCP_ALLOW_CLEARTEXT_HTTP=1` is set, matching the MCP proxy. Existing remote-http hook installs must switch to `https://`/loopback or set the opt-in. The shared hook runner also ships to the Codex and Claude Code plugins, so those packages are included in this changeset.
