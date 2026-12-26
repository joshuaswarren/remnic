---
"@remnic/core": patch
"@remnic/server": minor
---

RFC 7591 dynamic client registration (`POST /register`) for app connectors: public `authorization_code` clients with PKCE and no client secret, plus confidential registrations accepted verbatim; persisted atomically to `~/.remnic/oauth-clients.json` (mode 0600), 50-client cap, https-only redirect URIs.

Stability: beta
