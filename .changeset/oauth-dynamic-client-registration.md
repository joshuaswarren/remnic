---
"@remnic/core": patch
"@remnic/server": minor
---

App connectors can register at `POST /register` (RFC 7591) without pasting credentials. Public and confidential clients use PKCE and operator approval, with optional refresh-token rotation. Configure each exact HTTPS callback in `server.oauth.redirectUris`. The server stores up to 50 registrations beside the token store in `oauth-clients.json` (mode 0600).

To free a slot, use the operator token with `DELETE /oauth/clients/:clientId`, using the `client_id` of an unused registration from `oauth-clients.json`. Removal takes effect without a restart. It prevents future authorization and refresh for that client but does not revoke issued access tokens.

Stability: stable
