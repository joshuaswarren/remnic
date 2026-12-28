---
"@remnic/core": patch
"@remnic/server": minor
---

App connectors can register at `POST /register` (RFC 7591) without pasting credentials. Public and confidential clients use PKCE and operator approval, with optional refresh-token rotation. Configure each exact HTTPS callback in `server.oauth.redirectUris`. The server stores up to 50 registrations beside the token store in `oauth-clients.json` (mode 0600).

Stability: stable
