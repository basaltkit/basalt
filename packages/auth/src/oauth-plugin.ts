import { BasaltError, createToken, ctx, definePlugin, isProductionEnvironment, tryCtx, type Container } from '@basaltkit/core'
import { route, type BasaltRoute, type HttpRequest } from '@basaltkit/http'
import { z } from 'zod'
import { AUTH } from './plugin.js'
import { MfaRequiredError } from './auth.js'
import { ACCOUNT_META, DEFAULT_AUTH_RATE_LIMIT } from './routes.js'
import { OAuth, OAuthCallbackInvalidError, OAuthDeniedError, OAuthProviderConfigError, type OAuthOptions, type OAuthProvider, stripTrailingSlashes } from './oauth.js'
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
   * Where to send the browser when the login fails for a reason it can act on
   * (a 4xx: expired or replayed state, the user cancelled at the provider —
   * `AUTH_OAUTH_DENIED` —, a refused account or domain): the callback is a page
   * the browser is on, so it gets a 302 here instead of a JSON error. The code
   * travels in the fragment: `#error=AUTH_OAUTH_STATE_INVALID` (plus
   * `&provider_error=access_denied` for a denial). A target that already has a
   * fragment (a hash router: `/#/sso`) gets them appended as its query
   * (`/#/sso?error=…`). A path stays on the callback's own host. A server-side
   * failure (5xx) still answers JSON, so it is logged. Omitted → JSON errors.
   */
  errorRedirect?: string
  /** Sees every 4xx failure of the callback, and may rename its code — see {@link FederatedFailureHook}. */
  onFailure?: FederatedFailureHook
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

/** A failure the person can act on: a 4xx {@link BasaltError}. */
const isClientFailure = (err: unknown): err is BasaltError => {
  if (!(err instanceof BasaltError)) return false
  const status = (err as { status?: unknown }).status
  return typeof status === 'number' && status >= 400 && status < 500
}

/** What {@link FederatedFailureHook} is told about the failed login. */
export interface FederatedFailureInfo {
  /** The callback / ACS request. */
  request: HttpRequest
  /** The provider name from the route (`:provider`). */
  provider: string
  /** The tenant the login happened on (`ctx().tenant?.id`), if any. */
  tenantId?: string
}

/**
 * Called when a federated login fails for a reason the person can act on (a
 * 4xx: expired state, the person cancelled, a refused assertion or account),
 * in the request's context — to record it in the app's own trail, and to name
 * it in the app's own terms: a returned string is the code the browser gets in
 * `errorRedirect`'s `error=` instead of the package's `AUTH_*` (letters,
 * digits, `_ . : -`, at most 64). Without `errorRedirect` the hook still runs
 * and the JSON error is unchanged. A 5xx never reaches it. A hook that throws,
 * or returns something that is not a code, is logged (`console.error`, with the
 * provider and tenant) and the failure is answered as if there were no hook —
 * the package's `AUTH_*` code: the browser came from the IdP, and a bug in the
 * app's trail must not leave the person on a JSON page.
 */
export type FederatedFailureHook = (err: BasaltError, info: FederatedFailureInfo) => Promise<string | void> | string | void

const APP_FAILURE_CODE = /^[A-Za-z0-9_.:-]{1,64}$/

/**
 * Runs {@link FederatedFailureHook} for a 4xx failure, then answers it with
 * `errorRedirect` (or rethrows). Shared with the SAML routes.
 */
export async function handleFederatedFailure(
  options: { errorRedirect?: string; onFailure?: FederatedFailureHook },
  err: unknown,
  info: Omit<FederatedFailureInfo, 'tenantId'>,
  base?: string,
): Promise<string> {
  if (!isClientFailure(err)) throw err
  let code: string | undefined
  if (options.onFailure) {
    const rawTenant = (tryCtx() as { tenant?: { id?: unknown } } | undefined)?.tenant?.id
    const tenantId = typeof rawTenant === 'string' && rawTenant !== '' ? rawTenant : undefined
    const where = `provider=${info.provider}${tenantId !== undefined ? ` tenant=${tenantId}` : ''} failure=${err.code}`
    try {
      const returned = await options.onFailure(err, { ...info, ...(tenantId !== undefined ? { tenantId } : {}) })
      if (returned !== undefined) {
        if (typeof returned === 'string' && APP_FAILURE_CODE.test(returned)) code = returned
        else console.error(`[basalt] onFailure returned ${JSON.stringify(returned)}, not a code (letters, digits, _ . : -, at most 64); answering ${err.code} (${where})`)
      }
    } catch (hookError) {
      // The person came from the IdP: answer the failure anyway, and keep the bug visible in the log.
      console.error(`[basalt] onFailure threw; answering ${err.code} (${where})`, hookError)
    }
  }
  return federatedFailure(options.errorRedirect, err, base, code)
}

/**
 * Turns a failed federated login into the redirect of `errorRedirect` (see
 * {@link OAuthRoutesOptions.errorRedirect}); rethrows when there is no target
 * or the failure is not the client's (not a 4xx {@link BasaltError}). Shared
 * with the SAML routes.
 */
export function federatedFailure(target: string | undefined, err: unknown, base?: string, code?: string): string {
  if (target === undefined || !isClientFailure(err)) throw err
  const params = new URLSearchParams({ error: code ?? err.code })
  if (err instanceof OAuthDeniedError) params.set('provider_error', err.providerError)
  const hash = target.indexOf('#')
  if (hash !== -1) {
    // A hash router: the route is the fragment, the error its query.
    const fragment = target.slice(hash + 1)
    const joined = `${target.slice(0, hash)}#${fragment}${fragment.includes('?') ? '&' : '?'}${params.toString()}`
    return base === undefined || !isPath(target) ? joined : resolveTarget(joined, base).toString()
  }
  if (base === undefined && isPath(target)) return `${target}#${params.toString()}`
  const url = base !== undefined ? resolveTarget(target, base) : new URL(target)
  url.hash = params.toString()
  return url.toString()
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
      // RFC 6749 §4.1.2.1: the provider returns either a code or an error.
      query: z.object({
        code: z.string().max(4096).optional(),
        state: z.string().max(4096).optional(),
        error: z.string().max(256).optional(),
        error_description: z.string().max(1024).optional(),
      }),
      async handler({ params, query, request, reply }) {
        // Single-use: the binding cookie is cleared whatever the outcome.
        reply.header('set-cookie', cookie('', 0))
        const base = await baseFor(request.headers as Record<string, unknown>)
        const binding = readCookie(request.headers.cookie, cookieName)
        let result: Awaited<ReturnType<OAuth['callback']>> | { mfaRedirect: string }
        try {
          result = await federatedLogin(
            options.mfaRedirect,
            async () => {
              const service = await oauth()
              if (query.error !== undefined) service.denied(params.provider, { error: query.error, state: query.state, binding })
              if (query.code === undefined) throw new OAuthCallbackInvalidError()
              return service.callback(params.provider, { code: query.code, state: query.state, redirectUri: redirectUri(base, params.provider), binding })
            },
            base,
          )
        } catch (err) {
          const location = await handleFederatedFailure(options, err, { request, provider: params.provider }, base)
          return reply.code(302).header('location', location).send()
        }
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
