---
"@remnic/plugin-agy": patch
"@remnic/plugin-devin": patch
Stability: stable
---

Two transport-hygiene fixes, mirroring the plugin-pi gate (#3754):

- Install preflight and MCP proxy fatal messages now redact daemon URLs (userinfo masked, query strings dropped) so credentials pasted into `REMNIC_DAEMON_URL` never reach stderr or the JSON-RPC error envelope.
- The shared hook runner no longer warns-and-sends to a non-loopback plain-`http://` daemon: it now fails closed (daemon disabled, hooks no-op with migration guidance) unless `REMNIC_MCP_ALLOW_CLEARTEXT_HTTP=1` is set, matching the MCP proxy. Existing remote-http hook installs must switch to `https://`/loopback or set the opt-in.
