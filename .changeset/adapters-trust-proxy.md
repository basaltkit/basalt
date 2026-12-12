---
'@basaltkit/http': minor
'@basaltkit/fastify': minor
'@basaltkit/express': minor
'@basaltkit/hono': minor
---

One `trustProxy` option on the three adapters, defaulting to `'loopback'` (BK-U18).

`request.ip` — the key of rate limits, the IP login throttle, API-key allowlists and the audit `ip` — now reads `X-Forwarded-For` from a proxy on the same machine by default, with `proxy-addr` semantics on all three adapters: behind the Apache or Caddy `basalt-deploy` installs, it is the real client instead of `127.0.0.1` (one shared rate-limit bucket); from anywhere else the socket address is kept, and a forged header changes nothing. Pass `trustProxy` (`false`, an address, a CIDR, a list, `'uniquelocal'`, or `(address, hop) => boolean`) for a proxy elsewhere. A hop count is not accepted (Fastify ignores numbers). `@basaltkit/http` exports the `TrustProxy` type and `DEFAULT_TRUST_PROXY`.

Behaviour change (protective default): an app behind a local proxy that relied on seeing the proxy address, or that set Fastify `trustProxy: true`, should check its setting — an explicit `fastify: { trustProxy }` still wins on Fastify, and an Express `app` you pass in keeps its own `trust proxy` unless `trustProxy` is given. On Hono, `getClientIp` still replaces it.
