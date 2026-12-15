---
'@basaltkit/auth': minor
---

On a route with `meta.apiKey: 'required'`, a key that does not verify (unknown, revoked or expired) is now answered `401 AUTH_APIKEY_INVALID` with `WWW-Authenticate: Bearer error="invalid_token"`. Before, it got `AUTH_APIKEY_REQUIRED`, the same as a request with no key, so an identity provider could not tell "my key is dead" from "I sent none".

This applies to those routes only. Elsewhere such a request still continues as anonymous, so `rejectInvalid: true` is no longer needed for SCIM and the like; it still turns this behaviour on for every route.
