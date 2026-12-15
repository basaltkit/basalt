import { randomBytes } from 'node:crypto'
import { BasaltError, ctx, type Container } from '@basaltkit/core'
import type { TokenPair } from './auth.js'
import type { PublicUser } from './stores.js'
import { AUTH } from './plugin.js'
import { stripTrailingSlashes } from './oauth.js'

/**
 * How a federated login (OAuth, SAML) reaches the page it redirects to:
 *
 * - `'fragment'` (default) — `#access_token=…&refresh_token=…` on the
 *   `successRedirect`; the page reads them from `location.hash`.
 * - `'code'` — `#login_code=…`, a single-use code that lives 60 s and is bound
 *   to the browser by an HttpOnly cookie; the page posts it to
 *   `POST /auth/login/redeem` (from `authRoutes`) and gets
 *   `{ user, accessToken, refreshToken }` and the session cookie back — the
 *   OAuth authorization-code shape, so no token ever sits in a URL or the
 *   browser history.
 */
export type LoginDelivery = 'fragment' | 'code'

/**
 * The base URL a login's callback is built on: a fixed string, or — for an
 * app where tenants bring their own domain — a function of the request's host
 * and resolved tenant that returns the base for THIS request, or `undefined`
 * to refuse it (400 `AUTH_CALLBACK_HOST_REFUSED`). Validate `host` against the
 * tenant's own domains: it comes from the request (`X-Forwarded-Host`, else
 * `Host`). The provider must have the resulting callback URL registered.
 */
export type CallbackBase =
  | string
  | ((request: { host: string | undefined; tenantId: string | undefined }) => string | undefined | Promise<string | undefined>)

/** The request's host is not one this login may call back to. */
export class CallbackHostRefusedError extends BasaltError {
  readonly status = 400
  constructor() {
    super('AUTH_CALLBACK_HOST_REFUSED', 'Sign-in is not available on this address.')
  }
}

const firstHeader = (value: unknown): string | undefined => {
  const raw = Array.isArray(value) ? value[0] : value
  if (typeof raw !== 'string') return undefined
  const first = raw.split(',')[0]!.trim()
  return first === '' ? undefined : first
}

/** The callback base for this request, without trailing slashes. */
export async function resolveCallbackBase(base: CallbackBase, headers: Record<string, unknown>): Promise<string> {
  let resolved: string | undefined
  if (typeof base === 'string') resolved = base
  else {
    const host = firstHeader(headers['x-forwarded-host']) ?? firstHeader(headers['host'])
    const tenantId = (ctx() as { tenant?: { id?: unknown } }).tenant?.id
    resolved = await base({ host, tenantId: typeof tenantId === 'string' ? tenantId : undefined })
  }
  if (typeof resolved !== 'string' || !/^https?:\/\/[^/]/i.test(resolved)) throw new CallbackHostRefusedError()
  return stripTrailingSlashes(resolved)
}

/**
 * A redirect target: an absolute URL, or a path (`/after-login`) on the
 * callback's own host — what lets one configuration serve every tenant domain.
 */
export function resolveTarget(target: string, base: string): URL {
  if (isPath(target)) return new URL(target, base)
  return new URL(target)
}

/** The HttpOnly cookie that binds a hand-off code to the browser it was issued to. */
export const loginHandoffCookieName = (secure: boolean): string => (secure ? '__Host-basalt_login' : 'basalt_login')

export const LOGIN_HANDOFF_COOKIE_MAX_AGE = 120

export const loginHandoffCookie = (secure: boolean, value: string, maxAge: number): string =>
  `${loginHandoffCookieName(secure)}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`

/**
 * Where to send the browser after a successful federated login, and the
 * cookie to set with it (`delivery: 'code'` only).
 */
export async function deliverLogin(
  result: { user: PublicUser; tokens: TokenPair; amr?: string[] },
  options: {
    successRedirect: string
    delivery: LoginDelivery | undefined
    /** Resolves a path target; without it a path stays relative (the browser keeps the request's host). */
    base: string | undefined
    secure: boolean
  },
): Promise<{ location: string; cookie?: string }> {
  const relative = options.base === undefined && isPath(options.successRedirect)
  const url = relative ? new URL(options.successRedirect, 'http://relative.invalid') : resolveTarget(options.successRedirect, options.base ?? '')
  const location = () => (relative ? `${url.pathname}${url.search}${url.hash}` : url.toString())
  if (options.delivery === 'code') {
    const binding = randomBytes(24).toString('base64url')
    const code = await (ctx().container as Container).get(AUTH).createLoginHandoff(result, binding)
    url.hash = new URLSearchParams({ login_code: code }).toString()
    return { location: location(), cookie: loginHandoffCookie(options.secure, binding, LOGIN_HANDOFF_COOKIE_MAX_AGE) }
  }
  url.hash = new URLSearchParams({ access_token: result.tokens.accessToken, refresh_token: result.tokens.refreshToken }).toString()
  return { location: location() }
}

export const isPath = (target: string): boolean => target.startsWith('/') && !target.startsWith('//')
