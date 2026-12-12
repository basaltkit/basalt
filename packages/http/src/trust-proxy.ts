/**
 * Which proxies the adapter believes about the client address
 * (`X-Forwarded-For`) when it sets `request.ip` — the key of per-client rate
 * limits, the IP login throttle and the audit `ip`. The same values on every
 * adapter, with the semantics of `proxy-addr` (what Fastify and Express use):
 *
 * - `false` — never: `request.ip` is the socket address.
 * - `true` — always: the left-most `X-Forwarded-For` entry. Only behind a proxy
 *   that overwrites the header; a client can set it otherwise.
 * - `'loopback'`, `'linklocal'`, `'uniquelocal'`, an address, a CIDR, or a list
 *   of them — trust those hops and take the first untrusted one from the right.
 * - (no hop count: a bare number cannot validate the immediate peer, so a
 *   direct client could spoof the header by sending enough hops — Fastify
 *   refuses it, and so does this type.)
 * - a function `(address, hop) => boolean`.
 *
 * Default {@link DEFAULT_TRUST_PROXY}: `'loopback'`. Behind the reverse proxy
 * `@basaltkit/deploy` installs (Apache or Caddy on 127.0.0.1), every request
 * would otherwise come from 127.0.0.1 and one person's failed logins would lock
 * everyone out. A client connecting directly is never on loopback, so its
 * `X-Forwarded-For` is ignored.
 */
export type TrustProxy = boolean | string | readonly string[] | ((address: string, hop: number) => boolean)

/** The adapters' default {@link TrustProxy}: proxies on the loopback interface. */
export const DEFAULT_TRUST_PROXY: TrustProxy = 'loopback'
