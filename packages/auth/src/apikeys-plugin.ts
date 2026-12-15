import { BasaltError, createToken, definePlugin, ensureMetadata, type RequestContext } from '@basaltkit/core'
import type { RequestEnricher, RouteGuard, RouteVisibilityCheck } from '@basaltkit/http'
import {
  ApiKeyIpNotAllowedError,
  ApiKeys,
  ScopeRequiredError,
  apiKeyDisplayPrefix,
  resolveTouchEveryMs,
  scopesSatisfy,
  type ApiKeyContext,
  type ApiKeysOptions,
  type ApiKeyUpdatedField,
} from './apikeys.js'
import { publicUser } from './auth.js'
import type { UserSource } from './stores.js'

declare module '@basaltkit/core' {
  interface RequestContext {
    /** Set when the request authenticated with an API key instead of a session. */
    apiKey?: ApiKeyContext
  }
  interface BasaltHooks {
    'auth:apikey_issued': { id: string; tenantId?: string; userId?: string; serviceId?: string }
    'auth:apikey_revoked': { id: string }
    /** A key's secret was replaced. `graceUntil` (ms) is when the replaced secret stops working, if it was given a grace window. */
    'auth:apikey_rotated': { id: string; tenantId?: string; userId?: string; serviceId?: string; graceUntil?: number }
    /** A key's mutable fields changed. `changes` lists field names only, never their values. */
    'auth:apikey_updated': {
      id: string
      tenantId?: string
      userId?: string
      serviceId?: string
      changes: ApiKeyUpdatedField[]
    }
    /**
     * A presented API key was refused: unknown/revoked/expired (`invalid`), used
     * from an address outside its `allowedIps` (`ip_not_allowed`), used
     * outside the tenant it is bound to (`tenant_mismatch`), used on a
     * session-only route (`not_allowed`) or beyond its scopes (`scope`). Never
     * carries the key itself.
     *
     * For an `invalid` key, `prefix` is the presented key's display prefix
     * (`mk_live_` plus six characters, what listings show; never the secret)
     * and `ip` the client address, so an app can throttle or alert per caller.
     * This event is excluded from `auditPlugin`'s default hook capture: any
     * unauthenticated client can trigger it on every request. Refusals of a
     * key that DID verify are also emitted as `auth:apikey_refused`, which is
     * audited by default.
     */
    'auth:apikey_rejected': {
      id?: string
      reason: 'invalid' | 'ip_not_allowed' | 'tenant_mismatch' | 'not_allowed' | 'scope'
      tenantId?: string
      prefix?: string
      ip?: string
    }
    /**
     * A key that verified was refused: used from an address outside its
     * `allowedIps` (`ip_not_allowed`), outside its tenant
     * (`tenant_mismatch`), on a session-only route (`not_allowed`) or beyond
     * its scopes (`scope`). Emitted right after the matching
     * `auth:apikey_rejected`. Unlike an unknown key, it is attributable (`id`)
     * and only a key holder can cause it, so `auditPlugin` records it by
     * default (`auth:**`): a cross-tenant probe with a real key leaves a trail.
     */
    'auth:apikey_refused': {
      id: string
      reason: 'ip_not_allowed' | 'tenant_mismatch' | 'not_allowed' | 'scope'
      tenantId?: string
    }
  }
}

declare module '@basaltkit/http' {
  interface RouteMeta {
    /**
     * `false` makes the route session-only: requests authenticated with an API
     * key are refused (403 `AUTH_APIKEY_NOT_ALLOWED`), whatever the key's scopes.
     * Key management and MFA routes declare it.
     *
     * `'required'` is the opposite: only an API key will do. A request with none
     * is answered 401 `AUTH_APIKEY_REQUIRED` with a `WWW-Authenticate: Bearer`
     * challenge — what machine clients such as a SCIM identity provider expect,
     * instead of a 403 for a missing scope. One whose key did not verify
     * (unknown, revoked, expired) is answered 401 `AUTH_APIKEY_INVALID` with
     * `error="invalid_token"`, on this route only — `rejectInvalid` does the
     * same for every route.
     */
    apiKey?: boolean | 'required'
  }
}

/** The key is bound to another tenant than the one this request resolved. */
export class ApiKeyTenantMismatchError extends BasaltError {
  readonly status = 403
  constructor() {
    super('AUTH_APIKEY_TENANT_MISMATCH', 'This API key is not valid for this tenant.')
  }
}

/**
 * The request presented two DIFFERENT API keys (`Authorization: Bearer mk_…`
 * and the key header). Neither is picked: which credential authorizes a
 * request must never depend on header precedence.
 */
export class ApiKeyAmbiguousError extends BasaltError {
  readonly status = 400
  constructor() {
    super('AUTH_APIKEY_AMBIGUOUS', 'Two different API keys were presented; send exactly one.')
  }
}

/**
 * A presented API key is unknown, revoked, expired or malformed. Thrown on a
 * route with `meta.apiKey: 'required'`, and on every route with
 * `apiKeysPlugin({ rejectInvalid: true })`; elsewhere such a request continues
 * as anonymous.
 */
export class ApiKeyInvalidError extends BasaltError {
  readonly status = 401
  constructor() {
    super('AUTH_APIKEY_INVALID', 'The API key is invalid, revoked or expired.')
  }
}

/** The route takes only an API key (`meta.apiKey: 'required'`) and the request carried none that verified. */
export class ApiKeyRequiredError extends BasaltError {
  readonly status = 401
  constructor() {
    super('AUTH_APIKEY_REQUIRED', 'An API key is required.')
  }
}

/** RFC 6750 challenge sent with {@link ApiKeyInvalidError}. */
const INVALID_TOKEN_CHALLENGE = 'Bearer error="invalid_token"'

/** The route only accepts an interactive session, not an API key. */
export class ApiKeyNotAllowedError extends BasaltError {
  readonly status = 403
  constructor() {
    super('AUTH_APIKEY_NOT_ALLOWED', 'This action requires an interactive session; API keys are not accepted.')
  }
}

/**
 * Route-meta keys that gate a route on the *identity* of the caller. A key that
 * does not hold `*` reaches such a route only when the route also declares
 * `meta.scopes` — otherwise a narrow key would inherit its owner's full powers
 * through `ctx().user`.
 */
const IDENTITY_GATED_META = ['auth', 'can', 'teamRole', 'audience'] as const

export const API_KEYS = createToken<ApiKeys>('auth:apikeys')

export interface ApiKeysPluginOptions extends ApiKeysOptions {
  /**
   * Header carrying the key, besides `Authorization: Bearer mk_...`.
   * Default `x-api-key`. A request carrying two different keys (one in each)
   * is refused with 400 `AUTH_APIKEY_AMBIGUOUS`.
   */
  header?: string
  /**
   * When provided, a key that carries a `userId` also populates `ctx().user`,
   * so scope-guarded routes can read the acting user. A service key (one with
   * a `serviceId`) never does.
   */
  users?: UserSource
  /**
   * Keys issued without a tenant (machine/platform keys) are refused on any
   * request that resolved a tenant, so they cannot be pointed at an arbitrary
   * tenant through `x-tenant-id`, a subdomain or the Host. Set `true` only for
   * trusted platform keys that must act across tenants. Default false.
   */
  allowTenantlessKeys?: boolean
  /**
   * By default a key that does not hold `*` is refused on routes gated by
   * `meta.auth`/`can`/`teamRole`/`audience` unless the route also declares
   * `meta.scopes` — scopes are an upper bound, not a label. `true` restores the
   * old behaviour where any key with a `userId` acts as its owner. Default false.
   */
  allowNarrowKeysOnUnscopedRoutes?: boolean
  /**
   * `true` refuses a request that presents an API key which does not verify
   * (unknown, revoked, expired, malformed) with 401 `AUTH_APIKEY_INVALID` and
   * `WWW-Authenticate: Bearer error="invalid_token"`, before any guard runs. A
   * machine client can then tell "my key is dead" from "this route needs a
   * scope". Default false: the request continues as anonymous and the route's
   * own guards answer (401 `AUTH_REQUIRED`, 403 `AUTH_SCOPE_REQUIRED`, or the
   * public response).
   */
  rejectInvalid?: boolean
}

/** Requests that presented an API key that did not verify (and went on as anonymous). */
const presentedInvalid = new WeakSet<object>()

const tenantOf = (context: RequestContext): string | undefined =>
  (context as { tenant?: { id?: unknown } }).tenant?.id as string | undefined

/**
 * Programmatic access via API keys. Registers an enricher that authenticates
 * `mk_`-prefixed bearers (or the configured header) and a guard that enforces
 * `meta.scopes` on routes. Pair with {@link apiKeyRoutes} for CRUD endpoints.
 */
export function apiKeysPlugin(options: ApiKeysPluginOptions = {}) {
  const header = options.header ?? 'x-api-key'
  return definePlugin({
    name: 'basalt:apikeys',
    register({ container, hooks }) {
      // The ApiKeys singleton is built lazily; fail at boot, not on the first
      // request, on an invalid option.
      resolveTouchEveryMs(options.touchEveryMs)
      container.singleton(API_KEYS, () => new ApiKeys({ ...options, hooks }))
      // A verified social login that adopts a never-verified account distrusts
      // whoever registered it: the keys they may have minted die with the rest
      // of their credentials (Auth revokes passwords, sessions, tokens and MFA).
      hooks.on('auth:social_account_adopted', async ({ user }) => {
        await container.get(API_KEYS).revokeAllForUser(user.id)
      })
      const metadata = ensureMetadata(container)

      const enricher: RequestEnricher = async ({ request, reply, context, container: c }) => {
        const ip = typeof request.ip === 'string' && request.ip.length > 0 ? request.ip : undefined
        const authHeader = request.headers.authorization
        const bearer =
          typeof authHeader === 'string' && authHeader.startsWith('Bearer mk_')
            ? authHeader.slice('Bearer '.length)
            : undefined
        const rawCustom = request.headers[header]
        const custom = typeof rawCustom === 'string' && rawCustom.length > 0 ? rawCustom : undefined
        // Both carriers present and disagreeing is refused outright: letting one
        // shadow the other means a stray or injected `Bearer mk_…` silently
        // replaces the key the client meant (and vice versa). Identical values
        // are harmless and accepted.
        if (bearer !== undefined && custom !== undefined && bearer !== custom) {
          await hooks.emit('auth:apikey_rejected', { reason: 'invalid', ...(ip !== undefined ? { ip } : {}) })
          throw new ApiKeyAmbiguousError()
        }
        const presented = bearer ?? custom
        if (!presented) return

        const result = await c.get(API_KEYS).authenticate(presented, { ip })
        if (!result.ok && result.reason === 'ip_not_allowed') {
          // A genuine key used from the wrong place: always refused, whatever
          // `rejectInvalid` says — silently downgrading to anonymous would hide
          // a misconfiguration (or a stolen key). Nothing is set, nothing touched.
          // Only the key holder can cause it, so it is also the attributable
          // `auth:apikey_refused` the audit records by default.
          const tenantId = result.record.tenantId
          const scope = { id: result.record.id, reason: 'ip_not_allowed' as const, ...(tenantId !== undefined ? { tenantId } : {}) }
          await hooks.emit('auth:apikey_rejected', { ...scope, ...(ip !== undefined ? { ip } : {}) })
          await hooks.emit('auth:apikey_refused', scope)
          throw new ApiKeyIpNotAllowedError()
        }
        const record = result.ok ? result.record : null
        if (!record) {
          const prefix = apiKeyDisplayPrefix(presented)
          await hooks.emit('auth:apikey_rejected', {
            reason: 'invalid',
            ...(prefix !== undefined ? { prefix } : {}),
            ...(ip !== undefined ? { ip } : {}),
          })
          if (options.rejectInvalid === true) {
            reply?.header('WWW-Authenticate', INVALID_TOKEN_CHALLENGE)
            throw new ApiKeyInvalidError()
          }
          // A route that takes only a key says so precisely (the guard).
          presentedInvalid.add(context)
          return
        }

        context.apiKey = {
          id: record.id,
          scopes: record.scopes,
          ...(record.tenantId !== undefined ? { tenantId: record.tenantId } : {}),
          ...(record.userId !== undefined ? { userId: record.userId } : {}),
          ...(record.serviceId !== undefined ? { serviceId: record.serviceId } : {}),
        }
        // A service key acts as its service, never as a user.
        if (record.userId && record.serviceId === undefined && options.users) {
          const user = await options.users.findById(record.userId)
          if (user) context.user = publicUser(user)
        }
      }
      metadata.add('http:enrichers', enricher)

      // Guard (runs after every enricher, so ctx().tenant is resolved): binds the
      // key to its tenant, refuses keys on session-only routes, and enforces
      // meta.scopes as an upper bound on what a key may reach.
      const guard: RouteGuard = async ({ route, context, reply }) => {
        const key = context.apiKey
        const meta = route.meta as Record<string, unknown> | undefined
        if (!key && meta?.['apiKey'] === 'required') {
          if (presentedInvalid.has(context)) {
            reply?.header('WWW-Authenticate', INVALID_TOKEN_CHALLENGE)
            throw new ApiKeyInvalidError()
          }
          reply?.header('WWW-Authenticate', 'Bearer')
          throw new ApiKeyRequiredError()
        }
        // A verified key refused: the catch-all event, then the attributable
        // one the audit records by default.
        const refuse = async (id: string, reason: 'tenant_mismatch' | 'not_allowed' | 'scope'): Promise<void> => {
          const tenantId = tenantOf(context)
          const payload = { id, reason, ...(tenantId !== undefined ? { tenantId } : {}) }
          await hooks.emit('auth:apikey_rejected', payload)
          await hooks.emit('auth:apikey_refused', payload)
        }
        if (key) {
          const reject = async (reason: 'tenant_mismatch' | 'not_allowed' | 'scope', error: Error) => {
            await refuse(key.id, reason)
            throw error
          }
          const tenantId = tenantOf(context)
          if (key.tenantId !== undefined) {
            // A tenant-bound key works only inside that tenant — never in another
            // one picked by the client, and never outside any tenant.
            if (tenantId !== key.tenantId) await reject('tenant_mismatch', new ApiKeyTenantMismatchError())
          } else if (tenantId !== undefined && options.allowTenantlessKeys !== true) {
            await reject('tenant_mismatch', new ApiKeyTenantMismatchError())
          }
          if (meta?.['apiKey'] === false) await reject('not_allowed', new ApiKeyNotAllowedError())

          const declared = meta?.['scopes']
          const hasScopes = Array.isArray(declared) && declared.length > 0
          if (
            !hasScopes &&
            options.allowNarrowKeysOnUnscopedRoutes !== true &&
            !key.scopes.includes('*') &&
            IDENTITY_GATED_META.some((k) => meta?.[k] !== undefined && meta?.[k] !== false)
          ) {
            await reject('scope', new ScopeRequiredError('*'))
          }
        }

        // A route declaring meta.scopes needs an API key holding them all.
        const required = meta?.['scopes']
        if (!Array.isArray(required) || required.length === 0) return
        const granted = key?.scopes ?? []
        for (const scope of required as string[]) {
          if (!scopesSatisfy(granted, [scope])) {
            if (key) await refuse(key.id, 'scope')
            throw new ScopeRequiredError(scope)
          }
        }
      }
      metadata.add('http:guards', guard)

      // Visibility (e.g. MCP `tools/list`): hide a route whose `meta.scopes`
      // the caller's key does not cover, or that refuses keys (`meta.apiKey:
      // false`) when the caller holds one. Pure — it reads ctx().apiKey, the
      // value the guard reads, and never emits `auth:apikey_rejected`.
      const visibility: RouteVisibilityCheck = ({ route, context }) => {
        const meta = route.meta as Record<string, unknown> | undefined
        const key = context['apiKey'] as ApiKeyContext | undefined
        if (key && meta?.['apiKey'] === false) return false
        const required = meta?.['scopes']
        if (!Array.isArray(required) || required.length === 0) {
          // Same rule as the guard: a narrow key (no `*`) never reaches an
          // identity-gated route that declares no scopes. Tenant binding is
          // NOT mirrored — the tenant may only resolve from the tool route's
          // own params, which a listing does not have.
          return !(
            key &&
            options.allowNarrowKeysOnUnscopedRoutes !== true &&
            !key.scopes.includes('*') &&
            IDENTITY_GATED_META.some((k) => meta?.[k] !== undefined && meta?.[k] !== false)
          )
        }
        const granted = key?.scopes ?? []
        return (required as string[]).every((scope) => scopesSatisfy(granted, [scope]))
      }
      metadata.add('http:route-visibility', visibility)
      // Claim `meta.scopes` for the adapters' boot-time guarded-meta check —
      // a scope-gated route without this plugin would serve unchecked.
      metadata.add('http:guarded-meta', 'scopes')
    },
  })
}
