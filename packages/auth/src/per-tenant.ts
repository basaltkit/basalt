import { tryCtx } from '@basaltkit/core'

/**
 * Identity providers for SSO: a fixed list, or a function that returns the
 * current tenant's — each firm configures its own Entra ID, Okta or SAML IdP.
 * The function runs inside the request (`ctx()` is available) and is told the
 * tenant id (`undefined` on the apex / without tenancy).
 */
export type ProvidersSource<P> = readonly P[] | ((context: { tenantId: string | undefined }) => readonly P[] | Promise<readonly P[]>)

export interface PerTenantOptions {
  /** How long a tenant's built service is reused, ms. Default 60 s — a changed IdP config is picked up within it (or call `invalidate`). */
  ttlMs?: number
  /** Most tenants kept at once (least recently used dropped). Default 1000. */
  max?: number
  now?: () => number
}

/**
 * A service built per tenant from its own configuration, cached for a short
 * time. Concurrent first requests share one build; a failed build is not
 * cached. The key is the current request's tenant.
 */
export class PerTenant<T> {
  private readonly entries = new Map<string, { value: Promise<T>; until: number }>()
  private readonly ttlMs: number
  private readonly max: number
  private readonly now: () => number

  constructor(
    private readonly build: (tenantId: string | undefined) => Promise<T>,
    options: PerTenantOptions = {},
  ) {
    this.ttlMs = options.ttlMs ?? 60_000
    this.max = options.max ?? 1000
    this.now = options.now ?? Date.now
  }

  /** The service for the current request's tenant. */
  current(): Promise<T> {
    const id = (tryCtx() as { tenant?: { id?: unknown } } | undefined)?.tenant?.id
    return this.for(typeof id === 'string' && id !== '' ? id : undefined)
  }

  for(tenantId: string | undefined): Promise<T> {
    const key = tenantId === undefined ? '\u0000apex' : `t:${tenantId}`
    const now = this.now()
    const hit = this.entries.get(key)
    if (hit && hit.until > now) {
      // Refresh recency for the LRU bound.
      this.entries.delete(key)
      this.entries.set(key, hit)
      return hit.value
    }
    const value = this.build(tenantId)
    const entry = { value, until: now + this.ttlMs }
    this.entries.delete(key)
    this.entries.set(key, entry)
    value.catch(() => {
      if (this.entries.get(key) === entry) this.entries.delete(key)
    })
    while (this.entries.size > this.max) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
    return value
  }

  /** Drop a tenant's cached service (after its IdP settings changed), or every one. */
  invalidate(tenantId?: string): void {
    if (tenantId === undefined) this.entries.clear()
    else this.entries.delete(`t:${tenantId}`)
  }
}
