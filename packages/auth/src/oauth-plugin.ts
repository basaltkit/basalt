import { createToken, ctx, definePlugin, isProductionEnvironment, type Container } from '@basaltkit/core'
import { route, type BasaltRoute } from '@basaltkit/http'
import { z } from 'zod'
import { AUTH } from './plugin.js'
import { ACCOUNT_META, DEFAULT_AUTH_RATE_LIMIT } from './routes.js'
import { OAuth, OAuthProviderConfigError, type OAuthOptions, type OAuthProvider, stripTrailingSlashes } from './oauth.js'
import { PerTenant, type ProvidersSource } from './per-tenant.js'

/** The OAuth service, when providers are a fixed list. With per-tenant providers use {@link OAUTH_SERVICES}. */
export const OAUTH = createToken<OAuth>('auth.oauth')

/** The OAuth service for the current request's tenant — works for fixed and per-tenant providers alike. */
export interface OAuthServices {
  current(): Promise<OAuth>
  /** Forget a tenant's cached providers (after its SSO settings changed), or every tenant's. */
  invalidate(tenantId?: string): void
}
export const OAUTH_SERVICES = createToken<OAuthServices>('auth.oauth.services')

export interface OAuthPluginOptions extends Omit<OAuthOptions, 'stateScope'> {
  /**
   * The providers: a list, or `({ tenantId }) => providers` for SSO configured
   * per tenant (each firm's own Entra ID / Okta, read from your database). A
   * per-tenant login's `state` is bound to its tenant.
   */
  providers: ProvidersSource<OAuthProvider>
  /** How long a tenant's providers are reused, ms. Default 60 s. Only for per-tenant providers. */
  providersTtlMs?: number
}

/**
 * Registers the {@link OAuth} service (tokens {@link OAUTH_SERVICES}, and
 * {@link OAUTH} for a fixed list). Pair it with {@link oauthRoutes} and register
 * both AFTER `authPlugin` — the service resolves `AUTH` to log users in.
 */
export function oauthPlugin(options: OAuthPluginOptions) {
  const { providers, providersTtlMs, ...oauthOptions } = options
  return definePlugin({
    name: 'basalt:auth:oauth',
    register({ container }) {
      if (typeof providers !== 'function') {
        container.singleton(OAUTH, (c) => new OAuth(c.get(AUTH), providers, oauthOptions))
        container.singleton(OAUTH_SERVICES, (c) => ({ current: async () => c.get(OAUTH), invalidate: () => {} }))
        return
      }
      container.singleton(OAUTH, () => {
        throw new OAuthProviderConfigError('providers are per tenant: use `await container.get(OAUTH_SERVICES).current()`')
      })
      container.singleton(OAUTH_SERVICES, (c) => {
        // One replay memory for every tenant instance: a rebuilt instance still refuses a used state.
        const consumedStates = new Map<string, number>()
        return new PerTenant<OAuth>(
          async (tenantId) =>
            new OAuth(
              c.get(AUTH),
              await providers({ tenantId }),
              { ...oauthOptions, stateScope: tenantId ?? '' },
              { consumedStates },
            ),
          providersTtlMs !== undefined ? { ttlMs: providersTtlMs } : {},
        )
      })
    },
  })
}

export interface OAuthRoutesOptions {
  /**
   * Base URL of your deployed app. The provider redirect_uri is built as
   * `${callbackBaseUrl}/auth/oauth/:provider/callback` and must be registered
   * with each provider.
   */
  callbackBaseUrl: string
  /**
   * When set, the callback redirects the browser here after a successful login
   * with `#access_token=…&refresh_token=…` in the fragment (for SPA flows).
   * When omitted, the callback responds with JSON `{ user, accessToken, refreshToken }`.
   */
  successRedirect?: string
  /**
   * The HttpOnly cookie that binds a login to the browser that started it.
   * `secure` defaults to true unless `NODE_ENV` is explicitly `development`
   * or `test` (an unset NODE_ENV counts as production); when secure, the cookie is named
   * `__Host-basalt_oauth` (host-only, so a sibling subdomain cannot plant it).
   */
  bindingCookie?: { secure?: boolean; maxAgeSeconds?: number }
  /**
   * `meta.rateLimit` on both routes (enforced by the http `securityPlugin`'s
   * rate limiter). Default 10 requests per minute per ip and route — each
   * callback costs a token-endpoint and a profile round-trip to the provider.
   * `false` removes it.
   */
  rateLimit?: { limit: number; windowMs: number } | false
}

const readCookie = (header: unknown, name: string): string | undefined => {
  if (typeof header !== 'string') return undefined
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key === name && rest.length > 0) {
      try {
        return decodeURIComponent(rest.join('='))
      } catch {
        return undefined
      }
    }
  }
  return undefined
}

/**
 * Ready-made OAuth routes:
 *  - `GET /auth/oauth/:provider` → 302 to the provider's authorize URL.
 *  - `GET /auth/oauth/:provider/callback` → exchanges the code and logs in.
 */
export function oauthRoutes(options: OAuthRoutesOptions): BasaltRoute[] {
  const oauth = () => (ctx().container as Container).get(OAUTH_SERVICES).current()
  const base = stripTrailingSlashes(options.callbackBaseUrl)
  const redirectUri = (provider: string): string => `${base}/auth/oauth/${provider}/callback`
  const secure = options.bindingCookie?.secure ?? isProductionEnvironment()
  const cookieName = secure ? '__Host-basalt_oauth' : 'basalt_oauth'
  const maxAge = options.bindingCookie?.maxAgeSeconds ?? 15 * 60
  // SameSite=Lax: the provider redirects back with a top-level GET, which Lax allows.
  const limit = options.rateLimit === false ? {} : { rateLimit: options.rateLimit ?? { ...DEFAULT_AUTH_RATE_LIMIT } }
  const cookie = (value: string, age: number): string =>
    `${cookieName}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? '; Secure' : ''}`

  return [
    route({
      method: 'GET',
      url: '/auth/oauth/:provider',
      meta: { ...ACCOUNT_META, ...limit },
      params: z.object({ provider: z.string() }),
      async handler({ params, reply }) {
        const { url, binding } = (await oauth()).authorize(params.provider, redirectUri(params.provider))
        return reply.code(302).header('set-cookie', cookie(binding, maxAge)).header('location', url).send()
      },
    }),
    route({
      method: 'GET',
      url: '/auth/oauth/:provider/callback',
      meta: { ...ACCOUNT_META, ...limit },
      params: z.object({ provider: z.string() }),
      query: z.object({ code: z.string().max(4096), state: z.string().max(4096) }),
      async handler({ params, query, request, reply }) {
        // Single-use: the binding cookie is cleared whatever the outcome.
        reply.header('set-cookie', cookie('', 0))
        const { user, tokens } = await (await oauth()).callback(params.provider, {
          code: query.code,
          state: query.state,
          redirectUri: redirectUri(params.provider),
          binding: readCookie(request.headers.cookie, cookieName),
        })
        if (options.successRedirect) {
          const url = new URL(options.successRedirect)
          url.hash = new URLSearchParams({
            access_token: tokens.accessToken,
            refresh_token: tokens.refreshToken,
          }).toString()
          return reply.code(302).header('location', url.toString()).send()
        }
        return { user, ...tokens }
      },
    }),
  ]
}
