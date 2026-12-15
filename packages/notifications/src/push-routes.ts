import { BasaltError, tryCtx } from '@basaltkit/core'
import { route, type BasaltRoute } from '@basaltkit/http'
import { z } from 'zod'
import {
  KNOWN_PUSH_SERVICES,
  WebPushEndpointRefusedError,
  isAllowedPushEndpoint,
  type PushSubscriptionStore,
} from './web-push.js'

class PushAuthRequiredError extends BasaltError {
  readonly status = 401
  constructor() {
    super('UNAUTHENTICATED', 'Sign in to manage push notifications.')
  }
}

const me = (): string => {
  const user = tryCtx()?.['user'] as { id?: string } | undefined
  if (!user?.id) throw new PushAuthRequiredError()
  return user.id
}

const base64url = (length: number) => z.string().regex(/^[A-Za-z0-9_-]+$/).max(length)

export interface PushSubscriptionRoutesOptions {
  store: PushSubscriptionStore
  /** The VAPID public key, served at `GET <prefix>/key` for `pushManager.subscribe`. */
  publicKey: string
  /** Path prefix. Default `/me/push`. */
  prefix?: string
  /** Push service hosts a subscription may point at. Default `KNOWN_PUSH_SERVICES`. */
  allowedServices?: readonly (string | RegExp)[]
  /** Extra meta on every route; `auth: true` is always applied on top. */
  meta?: Record<string, unknown>
}

/**
 * Registering the caller's browsers for Web Push:
 *
 * - `GET  /me/push/key` — the VAPID public key (`applicationServerKey`);
 * - `POST /me/push/subscriptions` — save `PushSubscription.toJSON()`;
 * - `DELETE /me/push/subscriptions` — `{ endpoint }`, on unsubscribe.
 *
 * The recipient is the session, never a parameter, and an endpoint must be a
 * known push service over https: the server later POSTs to it, so any other
 * URL is refused (`400 WEB_PUSH_ENDPOINT_REFUSED`) rather than turned into a
 * request the server makes for the client.
 */
export function pushSubscriptionRoutes(options: PushSubscriptionRoutesOptions): BasaltRoute[] {
  const prefix = options.prefix ?? '/me/push'
  const meta = { ...options.meta, auth: true }
  const allow = options.allowedServices ?? KNOWN_PUSH_SERVICES
  return [
    route({
      method: 'GET',
      url: `${prefix}/key`,
      meta,
      handler: () => ({ publicKey: options.publicKey }),
    }),
    route({
      method: 'POST',
      url: `${prefix}/subscriptions`,
      meta,
      body: z.object({
        endpoint: z.string().max(2048),
        keys: z.object({ p256dh: base64url(128), auth: base64url(64) }),
      }),
      async handler({ body, reply }) {
        if (!isAllowedPushEndpoint(body.endpoint, allow)) throw new WebPushEndpointRefusedError()
        await options.store.save(me(), { endpoint: body.endpoint, keys: body.keys, createdAt: Date.now() })
        return reply.code(201).send({ ok: true })
      },
    }),
    route({
      method: 'DELETE',
      url: `${prefix}/subscriptions`,
      meta,
      body: z.object({ endpoint: z.string().max(2048) }),
      async handler({ body, reply }) {
        // Only one of the caller's own: an endpoint is a capability, not a key
        // anyone may name.
        const mine = await options.store.list(me())
        if (mine.some((s) => s.endpoint === body.endpoint)) await options.store.remove(body.endpoint)
        return reply.code(204).send()
      },
    }),
  ]
}
