import { createToken, ctx, definePlugin, isProductionEnvironment, type Container } from '@basaltkit/core'
import { route, type BasaltRoute } from '@basaltkit/http'
import { z } from 'zod'
import { AUTH } from './plugin.js'
import { MfaRequiredError } from './auth.js'
import { ACCOUNT_META, DEFAULT_AUTH_RATE_LIMIT } from './routes.js'
import { OAuth, OAuthProviderConfigError, type OAuthOptions, type OAuthProvider, stripTrailingSlashes } from './oauth.js'
import { PerTenant, type PerTenantOptions, type ProvidersSource } from './per-tenant.js'
import { deliverLogin, isPath, resolveCallbackBase, resolveTarget, type CallbackBase, type LoginDelivery } from './login-delivery.js'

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
  /** More of the request in the per-tenant cache key — the host, a settings version. See {@link PerTenantOptions.key}. */
  providersKey?: () => string | undefined
}

/**
 * Registers the {@link OAuth} service (tokens {@link OAUTH_SERVICES}, and
 * {@link OAUTH} for a fixed list). Pair it with {@link oauthRoutes} and register
 * both AFTER `authPlugin` — the service resolves `AUTH` to log users in.
 */
export function oauthPlugin(options: OAuthPluginOptions) {
  const { providers, providersTtlMs, providersKey, ...oauthOptions } = options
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
          { ...(providersTtlMs !== undefined ? { ttlMs: providersTtlMs } : {}), ...(providersKey ? { key: providersKey } : {}) },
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
   *
   * Tenants on their own domains: pass a function of the request's `host` and
   * resolved `tenantId` that returns the base for this request — after
   * checking the host is one of that tenant's domains — or `undefined` to
   * refuse (400 `AUTH_CALLBACK_HOST_REFUSED`). Both legs of a login resolve it
   * the same way, so the redirect_uri matches.
   */
  callbackBaseUrl: CallbackBase
  /**
   * When set, the callback redirects the browser here after a successful
   * login (for SPA flows); how the result travels is `delivery`. A path
   * (`/after-login`) stays on the callback's own host. When omitted, the
   * callback responds with JSON `{ user, accessToken, refreshToken }`.
   */
  successRedirect?: string
  /**
   * How the login reaches `successRedirect`: `'fragment'` (default) puts the
   * tokens in `#access_token=…&refresh_token=…`; `'code'` puts a single-use,
   * browser-bound `#login_code=…` there instead, which the page exchanges at
   * `POST /auth/login/redeem` (from `authRoutes`) — no token in any URL.
   */
  delivery?: LoginDelivery
  /**
   * Where to send the browser when the account has MFA: the callback cannot
   * take a code, so it redirects here with `#mfa_challenge=…` in the fragment;
   * the page asks for the code and posts both to `POST /auth/login/mfa`.
   * Omitted → the callback answers 401 `AUTH_MFA_REQUIRED` with
   * `details.challenge`.
   */
  mfaRedirect?: string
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

/**
 * Runs a federated login. When it needs an MFA code and `target` is set, the
 * result is the page to send the browser to, with the challenge in the
 * fragment. Shared with the SAML routes.
 */
export async function federatedLogin<T>(
  target: string | undefined,
  login: () => Promise<T>,
  /** Resolves a path `target` (`/mfa`) on this host; without it, `target` must be absolute. */
  base?: string,
): Promise<T | { mfaRedirect: string }> {
  try {
    return await login()
  } catch (err) {
    if (target === undefined || !(err instanceof MfaRequiredError) || err.challenge === undefined) throw err
    const fragment = new URLSearchParams({ mfa_challenge: err.challenge }).toString()
    // A path with no base stays relative: the browser keeps the request's host.
    if (base === undefined && isPath(target)) return { mfaRedirect: `${target.split('#')[0]}#${fragment}` }
    const url = base !== undefined ? resolveTarget(target, base) : new URL(target)
    url.hash = fragment
    return { mfaRedirect: url.toString() }
  }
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
  const fixedBase = typeof options.callbackBaseUrl === 'string' ? stripTrailingSlashes(options.callbackBaseUrl) : undefined
  const baseFor = async (headers: Record<string, unknown>): Promise<string> => fixedBase ?? (await resolveCallbackBase(options.callbackBaseUrl, headers))
  const redirectUri = (base: string, provider: string): string => `${base}/auth/oauth/${provider}/callback`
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
      async handler({ params, request, reply }) {
        const base = await baseFor(request.headers as Record<string, unknown>)
        const { url, binding } = (await oauth()).authorize(params.provider, redirectUri(base, params.provider))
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
        const base = await baseFor(request.headers as Record<string, unknown>)
        const result = await federatedLogin(
          options.mfaRedirect,
          async () =>
            (await oauth()).callback(params.provider, {
              code: query.code,
              state: query.state,
              redirectUri: redirectUri(base, params.provider),
              binding: readCookie(request.headers.cookie, cookieName),
            }),
          base,
        )
        if ('mfaRedirect' in result) return reply.code(302).header('location', result.mfaRedirect).send()
        const { user, tokens } = result
        if (options.successRedirect) {
          const delivered = await deliverLogin(result, { successRedirect: options.successRedirect, delivery: options.delivery, base, secure })
          if (delivered.cookie) reply.header('set-cookie', delivered.cookie)
          return reply.code(302).header('location', delivered.location).send()
        }
        return { user, ...tokens }
      },
    }),
  ]
}
