import { ctx, BasaltError, type Container } from '@basaltkit/core'
import { route, withRouteMeta, type BasaltRoute, type RouteMetaDefaults } from '@basaltkit/http'
import { z } from 'zod'
import { AUTH, CsrfRejectedError, isCsrfRejected } from './plugin.js'
import { RegistrationClosedError, type RegisterPolicy } from './auth.js'
import { API_KEYS } from './apikeys-plugin.js'
import { ApiKeyNotFoundError } from './apikeys.js'
import { loginHandoffCookie, loginHandoffCookieName } from './login-delivery.js'
import { MAX_PASSWORD_LENGTH, passwordSchema, type PasswordPolicy } from './password-policy.js'

export { MAX_PASSWORD_LENGTH, type PasswordPolicy }


/**
 * Who may sign up through `POST /auth/register`:
 *  - `'open'`: anyone (ignores `registerPolicy` of the auth options);
 *  - `'closed'`: the route answers 404 `AUTH_REGISTRATION_CLOSED` to every
 *    request — a static answer that says nothing about any address;
 *  - a {@link RegisterPolicy}: asked per request with the canonical email and
 *    the request's tenant. A refusal answers the SAME 202 as a success, creates
 *    nothing and emits `auth:register_refused`, so the response cannot be used
 *    to learn who was invited.
 */
export type RegisterOption = 'open' | 'closed' | RegisterPolicy

export interface AuthRoutesOptions {
  /**
   * Registration policy for `POST /auth/register`. Default: the
   * `registerPolicy` given to `authPlugin()` (open when there is none). Use
   * `@basaltkit/teams`' `teamsInviteGate(teams)` for invite-only tenant hosts.
   */
  register?: RegisterOption
  /**
   * A minimum length, or the schema itself, for CHOOSING a password: register
   * and reset. Login never applies it (an older, shorter password still signs
   * in). Default: `min(8)`. Whatever the
   * policy, passwords are capped at {@link MAX_PASSWORD_LENGTH} characters
   * before it runs, so an oversized body never reaches the password hasher.
   */
  password?: PasswordPolicy | z.ZodType<string>
  /**
   * Per-route rate limit (`meta.rateLimit`, enforced per client ip by
   * `securityPlugin` when its rate limiter is on) for the unauthenticated
   * routes that hash, mail or guess: register, login, verification requests
   * and password forgot/reset.
   * Default {@link DEFAULT_AUTH_RATE_LIMIT}; pass `false` to omit it.
   */
  rateLimit?: { limit: number; windowMs: number } | false
  /**
   * Whether a sign-in (`POST /auth/login`, `/auth/login/mfa`,
   * `/auth/login/redeem`) also opens a server session and sets its cookie,
   * next to the tokens in the body. Default `true`. An app whose clients only
   * use the bearer tokens (a SPA with `Authorization`) sets `false`: no
   * session row is created that no client would ever present (it would only
   * sit in the store until it expired), and no cookie is set.
   */
  session?: boolean
  /**
   * Meta added to every route, as defaults (see `withRouteMeta`): a key a
   * route declares itself is kept. E.g. `{ tenant: false }` under
   * `tenancyPlugin({ required: true })`; a function decides per route.
   */
  meta?: RouteMetaDefaults
  /**
   * Only these groups of routes (BK-007). Default: all of them.
   * - `register`: `POST /auth/register`;
   * - `login`: `POST /auth/login`, `/auth/login/mfa`, `/auth/login/redeem`;
   * - `session`: `POST /auth/refresh`, `POST /auth/logout`, `GET /auth/me`;
   * - `verify`: `POST /auth/verify/request`, `POST /auth/verify`;
   * - `password`: `POST /auth/password/forgot`, `POST /auth/password/reset`.
   *
   * An app with its own login keeps e.g. `['verify', 'password']` without
   * filtering the list by URL (which silently keeps a route the package adds
   * later).
   */
  only?: readonly AuthRouteGroup[]
  /**
   * Picks the `sessionProfiles` entry for a password login from the request —
   * e.g. `(request) => request.headers['x-client-type'] === 'mobile' ? 'mobile' : undefined`
   * (BK-002). `undefined` uses the default lifetimes. Federated logins (OAuth,
   * SAML) use the defaults.
   */
  sessionProfile?: (request: { headers: Record<string, string | string[] | undefined> }) => string | undefined
  /**
   * Path the routes are served under instead of `/auth` — e.g. `'/api/auth'`
   * gives `POST /api/auth/login`. Default `'/auth'`.
   */
  basePath?: string
}

/** The groups {@link AuthRoutesOptions.only} chooses from. */
export type AuthRouteGroup = 'register' | 'login' | 'session' | 'verify' | 'password'

const AUTH_ROUTE_GROUPS: Readonly<Record<string, AuthRouteGroup>> = {
  '/auth/register': 'register',
  '/auth/login': 'login',
  '/auth/login/mfa': 'login',
  '/auth/login/redeem': 'login',
  '/auth/refresh': 'session',
  '/auth/logout': 'session',
  '/auth/me': 'session',
  '/auth/verify/request': 'verify',
  '/auth/verify': 'verify',
  '/auth/password/forgot': 'password',
  '/auth/password/reset': 'password',
}

/** `'/api/auth/'` → `'/api/auth'`; refuses anything that is not an absolute path. */
function normalizeBasePath(basePath: string | undefined): string {
  if (basePath === undefined) return '/auth'
  // A loop, not /\/+$/: that regex is polynomial on a long run of slashes.
  let end = basePath.length
  while (end > 0 && basePath.charCodeAt(end - 1) === 47 /* '/' */) end--
  const trimmed = basePath.slice(0, end)
  if (basePath.length > 256 || !/^\/[A-Za-z0-9._~\/-]*$/.test(basePath) || trimmed === '' || trimmed.includes('//')) {
    throw new TypeError(`basePath must be an absolute path like '/api/auth', got ${JSON.stringify(basePath)}`)
  }
  return trimmed
}

/** Moves routes declared under `/auth` to `basePath` (unchanged when it is `/auth`). */
function rebase(routes: BasaltRoute[], basePath: string): BasaltRoute[] {
  if (basePath === '/auth') return routes
  return routes.map((r) => (r.url.startsWith('/auth/') ? { ...r, url: basePath + r.url.slice('/auth'.length) } : r))
}

/** Options shared by the route factories that take nothing else. */
export interface PackageRoutesOptions {
  /** Meta added to every route, as defaults — see {@link AuthRoutesOptions.meta}. */
  meta?: RouteMetaDefaults
}

/** Options of {@link mfaRoutes}. */
export interface MfaRoutesOptions extends PackageRoutesOptions {
  /** Path the routes are served under instead of `/auth` (`/api/auth/mfa/enroll`, …). Default `'/auth'`. */
  basePath?: string
}

/**
 * Route meta shared by the account routes (sign-in, profile, MFA self-service):
 * `account: true` exempts them from tenant-membership guards (they are about
 * the caller, not a tenant's data — `@basaltkit/teams` honours it) and
 * `mfa: false` keeps them reachable before MFA under `requireMfa`.
 */
export const ACCOUNT_META = { account: true, mfa: false } as const

/** RFC 5321 caps a forward path at 254 characters. */
export const MAX_EMAIL_LENGTH = 254
/** Default `meta.rateLimit` on the public auth routes: 10 requests per minute per ip and route. */
export const DEFAULT_AUTH_RATE_LIMIT = { limit: 10, windowMs: 60_000 } as const

const email = () => z.string().trim().max(MAX_EMAIL_LENGTH).email()
const token = () => z.string().max(512)
const auth = () => (ctx().container as Container).get(AUTH)
const apiKeys = () => (ctx().container as Container).get(API_KEYS)

/**
 * Ready-made auth routes — register them in fastifyPlugin({ routes }):
 * register · login · refresh · logout · me, plus email verification
 * (`/auth/verify/request`, `/auth/verify`) and password reset
 * (`/auth/password/forgot`, `/auth/password/reset`).
 * Every one is a plain BasaltRoute: replace or omit any of them freely.
 */
export function authRoutes(options: AuthRoutesOptions = {}): BasaltRoute[] {
  const basePath = normalizeBasePath(options.basePath)
  const only = options.only === undefined ? undefined : new Set<AuthRouteGroup>(options.only)
  if (only) {
    for (const group of only) {
      if (!Object.values(AUTH_ROUTE_GROUPS).includes(group)) {
        throw new TypeError(`authRoutes({ only }): unknown group ${JSON.stringify(group)}`)
      }
    }
  }
  const routes = rebase(
    allAuthRoutes(options).filter((r) => {
      if (!only) return true
      const group = AUTH_ROUTE_GROUPS[r.url]
      // A route this map does not know yet stays out of an explicit subset.
      return group !== undefined && only.has(group)
    }),
    basePath,
  )
  return withRouteMeta(routes, options.meta)
}

function allAuthRoutes(options: AuthRoutesOptions): BasaltRoute[] {
  const password = passwordSchema(options.password ?? undefined)
  const credentials = z.object({ email: email(), password })
  const limit = options.rateLimit === false ? {} : { rateLimit: options.rateLimit ?? { ...DEFAULT_AUTH_RATE_LIMIT } }
  // Every route here is about the caller's own account: exempt from the
  // tenant-membership guard (`account`) and reachable before MFA (`mfa: false`).
  const account = ACCOUNT_META
  const register = options.register
  /** The server session of a sign-in, unless `session: false` (tokens only). */
  const openSession = async (reply: { header(name: string, value: string): unknown }, userId: string, amr: string[] | undefined): Promise<void> => {
    if (options.session === false) return
    const session = await auth().createSession(userId, amr ? { amr } : {})
    const sessionCookie = auth().sessionCookieHeader(session.id)
    if (sessionCookie) reply.header('set-cookie', sessionCookie)
  }

  return [
    register === 'closed'
      ? // No body schema: every request gets the same 404, whatever it sends.
        route({
          method: 'POST',
          url: '/auth/register',
          meta: { ...account, ...limit },
          handler() {
            throw new RegistrationClosedError()
          },
        })
      : route({
      method: 'POST',
      url: '/auth/register',
      meta: { ...account, ...limit },
      body: credentials,
      // Enumeration-safe: the same 202 whether the email is new or already taken
      // (a collision is signalled out-of-band via auth:register_existing_email),
      // and whether a registration policy admitted it or not
      // (auth:register_refused).
      async handler({ body, reply }) {
        await auth().registerSafely(
          body.email,
          body.password,
          register === undefined ? {} : { policy: register === 'open' ? null : register },
        )
        return reply.code(202).send({ ok: true })
      },
    }),

    route({
      method: 'POST',
      url: '/auth/login',
      meta: { ...account, ...limit },
      // The password policy is for choosing a password (register, reset), never
      // for presenting one (BK-U17): an account whose password predates a
      // stricter policy must still sign in, and a refusal here would tell a
      // stranger what the policy is. Only the length cap stays (hasher DoS).
      body: z.object({
        email: email(),
        password: z.string().min(1).max(MAX_PASSWORD_LENGTH),
        mfaCode: z.string().max(64).optional(),
      }),
      async handler({ body, request, reply }) {
        const profile = options.sessionProfile?.(request as { headers: Record<string, string | string[] | undefined> })
        const { user, tokens, amr } = await auth().login(body.email, body.password, body.mfaCode, {
          ...(request.ip ? { ip: request.ip } : {}),
          ...(profile !== undefined ? { profile } : {}),
        })
        await openSession(reply, user.id, amr)
        return { user, ...tokens }
      },
    }),

    route({
      method: 'POST',
      url: '/auth/login/mfa',
      meta: { ...account, ...limit },
      // The second step of an OAuth/SAML login that answered AUTH_MFA_REQUIRED
      // with `details.challenge`.
      body: z.object({ challenge: z.string().min(1).max(4096), code: z.string().min(1).max(64) }),
      async handler({ body, reply }) {
        const { user, tokens, amr } = await auth().completeMfaChallenge(body.challenge, body.code)
        await openSession(reply, user.id, amr)
        return { user, ...tokens }
      },
    }),

    route({
      method: 'POST',
      url: '/auth/login/redeem',
      meta: { ...account, ...limit },
      // The page an OAuth/SAML login redirected to with `#login_code=…`
      // (`delivery: 'code'`) trades it here, from the browser that holds the
      // binding cookie the callback set.
      body: z.object({ code: z.string().min(1).max(8192) }),
      async handler({ body, request, reply }) {
        const cookies = request.headers.cookie
        const binding = readCookieValue(cookies, loginHandoffCookieName(true)) ?? readCookieValue(cookies, loginHandoffCookieName(false))
        const secure = readCookieValue(cookies, loginHandoffCookieName(true)) !== undefined
        // Single-use, whatever the outcome.
        reply.header('set-cookie', loginHandoffCookie(secure, '', 0))
        const { user, tokens, amr } = await auth().redeemLoginHandoff(body.code, binding)
        await openSession(reply, user.id, amr)
        return { user, ...tokens }
      },
    }),

    route({
      method: 'POST',
      url: '/auth/refresh',
      meta: { ...account },
      body: z.object({ refreshToken: token() }),
      async handler({ body }) {
        return auth().refresh(body.refreshToken)
      },
    }),

    route({
      method: 'POST',
      url: '/auth/logout',
      meta: { ...account },
      // The refresh token is optional: a SPA on the HttpOnly session cookie
      // alone never sees one, and ends its session with an empty body.
      body: z.object({ refreshToken: token().optional() }).optional(),
      async handler({ body, request, reply }) {
        const refreshToken = body?.refreshToken
        if (refreshToken) await auth().revoke(refreshToken)
        const headerSession = request.headers['x-session-id']
        if (typeof headerSession === 'string') await auth().logout(headerSession)
        const cookieSession = auth().sessionIdFromCookie(request.headers.cookie as string | undefined)
        if (cookieSession && isCsrfRejected(ctx())) {
          // A cross-site request must not end the cookie session (logout CSRF).
          // With nothing else to act on, say so instead of a silent 204.
          if (!refreshToken && typeof headerSession !== 'string') throw new CsrfRejectedError()
          return reply.code(204).send()
        }
        if (cookieSession) await auth().logout(cookieSession)
        const expiredCookie = auth().expiredSessionCookieHeader()
        if (expiredCookie) reply.header('set-cookie', expiredCookie)
        return reply.code(204).send()
      },
    }),

    route({
      method: 'GET',
      url: '/auth/me',
      meta: { auth: true, ...account },
      async handler() {
        return ctx().user
      },
    }),

    // --- email verification ------------------------------------------------
    route({
      method: 'POST',
      url: '/auth/verify/request',
      meta: { ...account, ...limit },
      body: z.object({ email: email() }),
      async handler({ body }) {
        // The app emails the token (via the auth:verify_requested hook). Always
        // 200, so the response never reveals whether the email has an account.
        await auth().requestEmailVerification(body.email)
        return { ok: true }
      },
    }),

    route({
      method: 'POST',
      url: '/auth/verify',
      meta: { ...account },
      body: z.object({ token: token() }),
      async handler({ body }) {
        return { user: await auth().verifyEmail(body.token) }
      },
    }),

    // --- password reset ----------------------------------------------------
    route({
      method: 'POST',
      url: '/auth/password/forgot',
      meta: { ...account, ...limit },
      body: z.object({ email: email() }),
      async handler({ body }) {
        await auth().requestPasswordReset(body.email)
        return { ok: true }
      },
    }),

    route({
      method: 'POST',
      url: '/auth/password/reset',
      // The same policy as register. Covering register and leaving reset behind
      // would let anyone walk a strong password back down to eight characters
      // through "forgot password" — a loophole worse than having no option.
      meta: { ...account, ...limit },
      body: z.object({ token: token(), password }),
      async handler({ body }) {
        await auth().resetPassword(body.token, body.password)
        return { ok: true }
      },
    }),
  ]
}

/** `?includeExpired=true|false` — a query string is text, so coerce it explicitly. */
const queryBoolean = z
  .enum(['true', 'false'])
  .optional()
  .transform((value) => value === 'true')

/**
 * Self-service routes for API keys, all requiring a logged-in user
 * (`meta.auth`) and refusing API keys (`meta.apiKey: false`, so a key can never
 * mint, extend, rotate or unrestrict a key). Keys are scoped to the caller's
 * tenant (`ctx().tenant`) and user; a caller only ever sees or changes keys
 * within that scope, anything else is 404 `AUTH_APIKEY_NOT_FOUND`. Service keys
 * (`serviceId`) have no user, so they are never reachable here: mint and manage
 * them with `ApiKeys` behind the app's own permission check.
 *
 * - `POST /apikeys` issues a key (the plaintext `key` is returned once);
 * - `GET /apikeys[?includeExpired=true]` lists live keys;
 * - `PATCH /apikeys/:id` changes `name`, `scopes`, `expiresAt` (`null` = never),
 *   `allowedIps` and `meta` in one write;
 * - `POST /apikeys/:id/rotate` replaces the secret (`graceMs` keeps the old one
 *   working that long) and returns the new `key` once;
 * - `DELETE /apikeys/:id` revokes.
 *
 * Register alongside {@link authRoutes} and pair with `apiKeysPlugin`.
 */
export function apiKeyRoutes(options: PackageRoutesOptions = {}): BasaltRoute[] {
  // `tenant` is set by @basaltkit/tenancy when present; read it without a hard
  // dependency on that package's type augmentation.
  const scope = (): { tenantId?: string; userId?: string } => {
    const c = ctx() as { tenant?: { id: string }; user?: { id: string } }
    return {
      ...(c.tenant ? { tenantId: c.tenant.id } : {}),
      ...(c.user ? { userId: c.user.id } : {}),
    }
  }

  /** The key, when it is within the caller's scope; otherwise 404. */
  const owned = async (id: string) => {
    const record = await apiKeys().get(id)
    const { tenantId, userId } = scope()
    if (!record || record.tenantId !== tenantId || record.userId !== userId) throw new ApiKeyNotFoundError()
    return record
  }

  const meta = z.record(z.string(), z.string())

  return withRouteMeta([
    route({
      method: 'POST',
      url: '/apikeys',
      // Session-only: a key must never mint, list or revoke keys (a narrow or
      // expiring key could otherwise mint a permanent '*' key).
      meta: { auth: true, apiKey: false },
      body: z.object({
        name: z.string().min(1).max(100),
        // Required (#581): a key's power is chosen, never defaulted to '*'.
        scopes: z.array(z.string().min(1)),
        expiresAt: z.number().int().positive().optional(),
        allowedIps: z.array(z.string()).optional(),
        meta: meta.optional(),
      }),
      async handler({ body, reply }) {
        const { record, key } = await apiKeys().issue({ ...body, ...scope() })
        // `key` is returned exactly once — it is never retrievable again.
        return reply.code(201).send({ ...record, key })
      },
    }),

    route({
      method: 'GET',
      url: '/apikeys',
      // Session-only: a key must never mint, list or revoke keys (a narrow or
      // expiring key could otherwise mint a permanent '*' key).
      meta: { auth: true, apiKey: false },
      query: z.object({ includeExpired: queryBoolean }),
      async handler({ query }) {
        return apiKeys().list({ ...scope(), includeExpired: query.includeExpired })
      },
    }),

    route({
      method: 'PATCH',
      url: '/apikeys/:id',
      meta: { auth: true, apiKey: false },
      params: z.object({ id: z.string() }),
      body: z.object({
        name: z.string().min(1).max(100).optional(),
        scopes: z.array(z.string().min(1)).optional(),
        expiresAt: z.number().int().positive().nullable().optional(),
        allowedIps: z.array(z.string()).nullable().optional(),
        meta: meta.nullable().optional(),
      }),
      async handler({ params, body }) {
        await owned(params.id)
        return apiKeys().update(params.id, body)
      },
    }),

    route({
      method: 'POST',
      url: '/apikeys/:id/rotate',
      meta: { auth: true, apiKey: false },
      params: z.object({ id: z.string() }),
      body: z.object({ graceMs: z.number().int().min(0).optional() }).optional(),
      async handler({ params, body, reply }) {
        await owned(params.id)
        const { record, key } = await apiKeys().rotate(params.id, { graceMs: body?.graceMs })
        // The new `key` is returned exactly once.
        return reply.code(201).send({ ...record, key })
      },
    }),

    route({
      method: 'DELETE',
      url: '/apikeys/:id',
      meta: { auth: true, apiKey: false },
      params: z.object({ id: z.string() }),
      async handler({ params, reply }) {
        // Only expose/act on keys within the caller's scope; otherwise 404.
        await owned(params.id)
        await apiKeys().revoke(params.id)
        return reply.code(204).send()
      },
    }),
  ], options.meta)
}

class MfaAuthRequiredError extends BasaltError {
  readonly status = 401
  constructor() {
    super('AUTH_REQUIRED', 'Authentication required.')
  }
}
const currentUserId = (): string => {
  const id = ctx().user?.id
  if (!id) throw new MfaAuthRequiredError()
  return id
}

/**
 * MFA (TOTP) self-service routes, all requiring a logged-in user: enroll,
 * activate (returns one-time recovery codes), status, and disable. Register
 * alongside {@link authRoutes} and enable MFA at login via the optional
 * `mfaCode` field on `POST /auth/login`.
 */
export function mfaRoutes(options: MfaRoutesOptions = {}): BasaltRoute[] {
  const basePath = normalizeBasePath(options.basePath)
  return withRouteMeta(rebase([
    route({
      method: 'POST',
      url: '/auth/mfa/enroll',
      meta: { auth: true, apiKey: false, ...ACCOUNT_META },
      async handler() {
        return auth().enrollMfa(currentUserId())
      },
    }),

    route({
      method: 'POST',
      url: '/auth/mfa/activate',
      meta: { auth: true, apiKey: false, ...ACCOUNT_META },
      body: z.object({ code: z.string().min(6).max(64) }),
      async handler({ body }) {
        return auth().activateMfa(currentUserId(), body.code)
      },
    }),

    route({
      method: 'GET',
      url: '/auth/mfa/status',
      meta: { auth: true, apiKey: false, ...ACCOUNT_META },
      async handler() {
        return auth().mfaStatus(currentUserId())
      },
    }),

    route({
      method: 'POST',
      url: '/auth/mfa/disable',
      // Account route, but NOT exempt from `requireMfa`: switching MFA off
      // under the policy needs an MFA sign-in.
      meta: { auth: true, apiKey: false, account: true },
      body: z.object({ code: z.string().min(6).max(64) }),
      async handler({ body, reply }) {
        await auth().disableMfa(currentUserId(), body.code)
        return reply.code(204).send()
      },
    }),
  ], basePath), options.meta)
}

/** One cookie's value from a `Cookie` header. */
function readCookieValue(header: unknown, name: string): string | undefined {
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
