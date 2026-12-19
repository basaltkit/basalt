import {
  createToken,
  definePlugin,
  ensureMetadata,
  runWithContext,
  tryCtx,
  type Container,
  type HookBus,
} from '@basaltkit/core'
import type { ResolutionRequest, TenantRef, TenantResolver } from './resolvers.js'
import {
  InvalidTenantIdError,
  assertValidTenantId,
  isValidTenantId,
  CentralOnlyRouteError,
  InvalidTenantMetaError,
  tenantMetaProblem,
  TenancyNotResolvedError,
  TenantNotFoundError,
  TenantAlreadyExistsError,
  TenantNotProvisionableError,
  TenantCreateUnsupportedError,
  TenantUpdateUnsupportedError,
  TENANT_STATUSES,
  TenantDeleteUnsupportedError,
  TenantResolutionConflictError,
  assertTenantServing,
  type Tenant,
  type TenantSource,
  type TenantStatus,
} from './tenant.js'
import { tryNormalizeDomain } from './custom-domains.js'

export {
  MemoryTenantSource,
  InvalidTenantIdError,
  TENANT_ID_PATTERN,
  RESERVED_TENANT_IDS,
  assertValidTenantId,
  isValidTenantId,
  CentralOnlyRouteError,
  InvalidTenantMetaError,
  tenantMetaProblem,
  TenancyNotResolvedError,
  TenantNotFoundError,
  TenantAlreadyExistsError,
  TenantNotProvisionableError,
  TenantCreateUnsupportedError,
  TenantUpdateUnsupportedError,
  TenantDeleteUnsupportedError,
  TenantNotReadyError,
  TenantSuspendedError,
  TenantStatusUnknownError,
  TenantResolutionConflictError,
  TENANT_STATUSES,
  isTenantReady,
  assertTenantServing,
  type Tenant,
  type TenantSource,
  type TenantStatus,
} from './tenant.js'
export {
  authoritative,
  subdomainResolver,
  domainResolver,
  headerResolver,
  routeResolver,
  type TenantResolver,
  type TenantRef,
  type ResolutionRequest,
} from './resolvers.js'
export {
  requireTenant,
  requireTenantId,
  tenantScoped,
  TenantRequiredError,
} from './scoped.js'

declare module '@basaltkit/core' {
  interface RequestContext {
    /** The tenant of the current request/job, set by tenancy. */
    tenant?: Tenant
  }
  interface BasaltHooks {
    /**
     * Emitted whenever execution enters a tenant context. `via` tells the two
     * entry points apart: `'run'` is `tenancy.run()` (a job, a script, a
     * nested switch), which always pairs with a later `'tenancy:exited'`;
     * `'http'` is the tenancy request enricher, whose context ends with the
     * request. Absent when emitted by something other than tenancy.
     */
    'tenancy:switched': { tenant: Tenant; via?: 'run' | 'http' }
    /**
     * Emitted when a `tenancy.run()` callback finishes — resolved or thrown —
     * still inside the tenant context it entered, so a listener can release
     * what it took on `'tenancy:switched'` (e.g. a leased database client).
     * Not emitted for HTTP requests: their resources end with the request
     * (return a disposer from an enricher instead).
     */
    'tenancy:exited': { tenant: Tenant }
    /**
     * A tenant was created AND provisioned — emitted by `tenancy.create()`
     * after `onProvision` has resolved, so a listener may assume the tenant's
     * storage exists and is usable (send the welcome email, seed demo data,
     * notify the admin panel).
     *
     * It does NOT fire if provisioning threw. That is deliberate: a listener
     * that reacts to a half-built tenant is worse than one that never runs.
     */
    'tenancy:created': { tenant: Tenant }
    /** `tenancy.update()` changed a tenant's record. */
    'tenancy:updated': { tenant: Tenant }
    /**
     * A tenant was removed — record and storage both gone.
     *
     * Emitted after the record is deleted, so a listener that reacts by
     * cleaning up rows of its own never finds the tenant still listed. It does
     * NOT fire when deprovisioning threw and the record was kept.
     */
    'tenancy:destroyed': { tenant: Tenant }
  }
}

/**
 * Everything `new Tenancy()` takes, by name. `tenancyPlugin` builds the facade
 * for you; construct it directly only for a test or a script that runs without
 * the plugin.
 */
export interface TenancyOptions {
  source: TenantSource
  resolvers: TenantResolver[]
  /** Where `tenancy:created`, `tenancy:destroyed` and `tenancy:switched` are emitted. */
  hooks?: HookBus
  /** See {@link TenancyPluginOptions.onProvision}. */
  onProvision?: (tenant: Tenant) => void | Promise<void>
  /** 'deferred' → `create()` returns before provisioning; see `provision()`. Default `'inline'`. */
  provisionMode?: 'inline' | 'deferred'
  /** See {@link TenancyPluginOptions.onDeprovision}. */
  onDeprovision?: (tenant: Tenant) => void | Promise<void>
  /** See {@link TenancyPluginOptions.canonicalDomain}. */
  canonicalDomain?: (tenant: Tenant) => string | undefined
  /**
   * The tenant-id grammar `create()`, `run()` and `resolve()` enforce.
   * Default {@link isValidTenantId}.
   */
  validateTenantId?: (id: string) => boolean
  /** How `resolve()` treats resolvers that name different tenants. Default `'precedence'`. */
  onConflict?: ResolverConflictPolicy
  /** See {@link TenancyPluginOptions.servingByDefault}. Default `true`. */
  servingByDefault?: boolean
}

/** Options of {@link Tenancy.run}. */
export interface TenantRunOptions {
  /**
   * Refuse a tenant whose status cannot serve (anything but `ready` or no
   * status), with the error the HTTP enricher throws. Defaults to the
   * Tenancy's `servingByDefault` (`true` unless turned off). Pass
   * `false` to enter a tenant that is not serving on purpose — lifecycle and
   * maintenance code.
   */
  serving?: boolean
}

export class Tenancy {
  private readonly source: TenantSource
  private readonly resolvers: TenantResolver[]
  private readonly hooks: HookBus | undefined
  private readonly onProvision: ((tenant: Tenant) => void | Promise<void>) | undefined
  private readonly provisionMode: 'inline' | 'deferred'
  private readonly onDeprovision: ((tenant: Tenant) => void | Promise<void>) | undefined
  private readonly canonicalDomain: ((tenant: Tenant) => string | undefined) | undefined
  private readonly validateTenantId: (id: string) => boolean
  private readonly resolution: { onConflict?: ResolverConflictPolicy }
  private readonly servingByDefault: boolean

  /**
   * `new Tenancy({ source, resolvers, ... })` — see {@link TenancyOptions}.
   */
  constructor(options: TenancyOptions)
  /**
   * The positional form, kept for compatibility. Prefer the options object:
   * nine positional arguments are easy to misalign.
   */
  constructor(
    source: TenantSource,
    resolvers: TenantResolver[],
    hooks?: HookBus,
    onProvision?: (tenant: Tenant) => void | Promise<void>,
    provisionMode?: 'inline' | 'deferred',
    onDeprovision?: (tenant: Tenant) => void | Promise<void>,
    canonicalDomain?: (tenant: Tenant) => string | undefined,
    validateTenantId?: (id: string) => boolean,
    resolution?: { onConflict?: ResolverConflictPolicy },
  )
  constructor(
    sourceOrOptions: TenantSource | TenancyOptions,
    resolvers?: TenantResolver[],
    hooks?: HookBus,
    onProvision?: (tenant: Tenant) => void | Promise<void>,
    provisionMode?: 'inline' | 'deferred',
    onDeprovision?: (tenant: Tenant) => void | Promise<void>,
    canonicalDomain?: (tenant: Tenant) => string | undefined,
    validateTenantId?: (id: string) => boolean,
    resolution: { onConflict?: ResolverConflictPolicy } = {},
  ) {
    // A TenantSource always has `find`; the options object never does (it
    // carries the source under `source`), so the two forms cannot be confused.
    const options: TenancyOptions =
      typeof (sourceOrOptions as TenantSource).find === 'function'
        ? {
            source: sourceOrOptions as TenantSource,
            resolvers: resolvers ?? [],
            ...(hooks !== undefined ? { hooks } : {}),
            ...(onProvision !== undefined ? { onProvision } : {}),
            ...(provisionMode !== undefined ? { provisionMode } : {}),
            ...(onDeprovision !== undefined ? { onDeprovision } : {}),
            ...(canonicalDomain !== undefined ? { canonicalDomain } : {}),
            ...(validateTenantId !== undefined ? { validateTenantId } : {}),
            ...(resolution.onConflict !== undefined ? { onConflict: resolution.onConflict } : {}),
          }
        : (sourceOrOptions as TenancyOptions)
    this.source = options.source
    this.resolvers = options.resolvers
    this.hooks = options.hooks
    this.onProvision = options.onProvision
    this.provisionMode = options.provisionMode ?? 'inline'
    this.onDeprovision = options.onDeprovision
    this.canonicalDomain = options.canonicalDomain
    this.validateTenantId = options.validateTenantId ?? isValidTenantId
    this.resolution = options.onConflict !== undefined ? { onConflict: options.onConflict } : {}
    // On unless turned off (#563): a security rule behind an opt-in protects
    // only whoever remembers it.
    this.servingByDefault = options.servingByDefault !== false
  }

  /** The tenant of the active context, if any. */
  current(): Tenant | undefined {
    return tryCtx()?.tenant
  }

  async find(id: string): Promise<Tenant | null> {
    return this.source.find(id)
  }

  /**
   * Registers a tenant and brings its storage into existence.
   *
   * Use this rather than `source.create()` directly. The source only persists
   * the record; a tenant whose row exists but whose schema does not is
   * immediately routable by `subdomainResolver`/`domainResolver` and fails on
   * its very first request with a raw database error. Going through here runs
   * `onProvision` before anyone can reach it.
   *
   * `onProvision` runs INSIDE the new tenant's context, like `onMigrate` and
   * `onSeed`, so `ctx().tenant` and any tenant-scoped client resolve correctly.
   * Entering the context opens no connection by itself, so provisioning work on
   * an admin connection (`CREATE SCHEMA`) is still fine.
   *
   * If provisioning throws, the error propagates and `tenancy:created` does not
   * fire — but **the tenant record has already been written**, because the
   * source persisted it first. That half-state is not rolled back: deleting is
   * not something every `TenantSource` can do, and a failed delete on top of a
   * failed provision loses the evidence. Provisioning is expected to be
   * idempotent so that a retry finishes the job — and that retry is
   * `provision(id)`, not a second `create()`.
   *
   * **An existing id is refused** with `TenantAlreadyExistsError` (409), whatever
   * its status: nothing is written, no hook fires, `onProvision` does not run.
   * Overwriting was never what a caller meant. The durable sources' `save` is an
   * upsert that replaces the whole record, so a double-submitted signup used to
   * erase the tenant's owner, reactivate a suspended account and re-run
   * provisioning over live data. Use the source's `save()` for an intentional
   * update.
   */
  async create(tenant: Tenant): Promise<Tenant> {
    // First, before any I/O: the id becomes a namespace segment in the cache,
    // storage, realtime and the database drivers, so an id outside the grammar
    // must never be persisted — an id like 'globex:user' or '..' would alias
    // another tenant's keys or files.
    assertValidTenantId(tenant.id, this.validateTenantId)
    // `create` when the source has it, `save` otherwise. `create` is the one
    // that refuses a duplicate atomically — MemoryTenantSource, tenancy-prisma
    // and tenancy-sqlite all have it — while `save` keeps a third-party source
    // that only upserts usable at all.
    const persist = this.source.create ?? this.source.save
    if (!persist) throw new TenantCreateUnsupportedError()

    // Checked before anything else, including for a source with `create`: a
    // save-only source has no other guard, and every source gets an error that
    // knows the existing status (and so can point a `failed` tenant at
    // `provision`). This alone is not race-free — two creates can both find
    // nothing — which is what the source's own `create` is for.
    const existing = await this.source.find(tenant.id)
    if (existing) {
      throw new TenantAlreadyExistsError(tenant.id, existing['status'] as TenantStatus | undefined)
    }

    tenant = stampDates(this.withCanonicalDomain(tenant), true)

    // Nothing to provision means nothing to wait for and nothing to gate on.
    // Stamping a status here would mark the record `provisioning` forever,
    // because nothing would ever clear it.
    if (!this.onProvision) {
      const created = await persist.call(this.source, tenant)
      await this.hooks?.emit('tenancy:created', { tenant: created })
      return created
    }

    const created = await persist.call(this.source, { ...tenant, status: 'provisioning' })
    // Deferred: the record exists and is marked, so the resolver already
    // answers 503 for it. A job calls `provision(id)` to finish the work.
    if (this.provisionMode === 'deferred') return created
    return this.provision(created)
  }

  /**
   * Runs `onProvision` for a tenant and flips its status to `ready` — or
   * `failed`, then rethrows.
   *
   * Public because background provisioning happens in ANOTHER PROCESS. A job
   * handler cannot receive a closure from the process that created the tenant,
   * so the worker re-enters here with the id and the app's own `onProvision`:
   *
   * ```ts
   * defineJob({
   *   name: 'tenant.provision',
   *   handle: ({ id }) => ctx().container.get(TENANCY).provision(id),
   * })
   * ```
   *
   * Idempotent by requirement, not by construction: `onProvision` may run again
   * after a failure, so write it with `CREATE SCHEMA IF NOT EXISTS` and
   * `migrate deploy`.
   */
  async provision(tenantOrId: Tenant | string): Promise<Tenant> {
    if (typeof tenantOrId === 'string') assertValidTenantId(tenantOrId, this.validateTenantId)
    const tenant =
      typeof tenantOrId === 'string' ? await this.source.find(tenantOrId) : tenantOrId
    if (!tenant) throw new TenantNotFoundError(tenantOrId as string)
    const status = tenant['status'] as TenantStatus | undefined
    if (status === 'suspended' || status === 'deleting') throw new TenantNotProvisionableError(tenant.id, status)
    if (!this.onProvision) return tenant

    try {
      // The tenant is not ready yet: lifecycle code enters it on purpose.
      await this.run(tenant, () => this.onProvision!(tenant), { serving: false })
    } catch (error) {
      // Marked, not deleted: the record is the only record that this tenant was
      // attempted at all, and the resolver now answers 503 instead of letting
      // requests hit storage that does not exist.
      await this.writeStatus(tenant, 'failed')
      throw error
    }
    const ready = await this.writeStatus(tenant, 'ready')
    await this.hooks?.emit('tenancy:created', { tenant: ready })
    return ready
  }

  /**
   * Removes a tenant: its storage first, then its record.
   *
   * **The order is the whole design.** Three steps, and each one is where it is
   * because the alternative loses something:
   *
   * 1. **Mark `deleting`.** The resolver stops serving the tenant before
   *    anything is torn down. Dropping a schema out from under live requests
   *    produces errors nobody can interpret, from a tenant that looked healthy
   *    a second earlier.
   * 2. **Run `onDeprovision` inside the tenant's context**, like `onProvision`,
   *    so a tenant-scoped client resolves to the storage being removed rather
   *    than to whatever the caller happened to be in.
   * 3. **Delete the record last.** The record is the only thing naming that
   *    storage. Delete it first and a failed teardown leaves a schema nobody
   *    can find, which is exactly the state a half-finished signup used to
   *    leave behind — the reason this method exists.
   *
   * If step 2 throws, the record survives, marked `deleting`, and the error
   * propagates: the evidence is kept and a retry can finish the job. `force`
   * removes the record anyway — for when the storage is already gone by other
   * means. It is a deliberate way to orphan storage, so it is never the default.
   */
  async destroy(id: string, options: { force?: boolean } = {}): Promise<void> {
    const remove = this.source.delete
    if (!remove) throw new TenantDeleteUnsupportedError()
    // Before any write: `run()` refuses an id outside the grammar, and finding
    // that out after the record is marked `deleting` would strand it there.
    assertValidTenantId(id, this.validateTenantId)

    const tenant = await this.source.find(id)
    if (!tenant) throw new TenantNotFoundError(id)

    const marked = await this.writeStatus(tenant, 'deleting')

    if (this.onDeprovision) {
      try {
        await this.run(marked, () => this.onDeprovision!(marked), { serving: false })
      } catch (error) {
        if (!options.force) throw error
      }
    }

    await remove.call(this.source, id)
    // Emitted after the record is gone, so a listener cleaning up its own rows
    // never finds the tenant still listed.
    await this.hooks?.emit('tenancy:destroyed', { tenant: marked })
  }

  /**
   * Adds the canonical domain to a tenant on its way in.
   *
   * Every durable source reads domains from one key, `tenant.domains`, and an
   * application that forgets it gets a tenant with none — silently, because
   * `subdomainResolver` answers from the `Host` without consulting the table.
   * The firm serves traffic; what is missing is the record that the address is
   * theirs, so a custom domain cannot be attached and nothing stops a second
   * firm claiming the same one.
   *
   * Added to what the tenant already declares, never substituted: the sources
   * replace the whole domain set on write, so substituting would erase the
   * firm's own address from the record it is created with.
   */
  private withCanonicalDomain(tenant: Tenant): Tenant {
    if (!this.canonicalDomain) return tenant
    const canonical = this.canonicalDomain(tenant)
    if (!canonical) return tenant
    const existing = (tenant as { domains?: unknown }).domains
    const domains = Array.isArray(existing)
      ? existing.filter((d): d is string => typeof d === 'string')
      : []
    if (domains.includes(canonical)) return tenant
    return { ...tenant, domains: [...domains, canonical] } as Tenant
  }

  /**
   * Changes a tenant's own fields (name, plan, domains, `suspended` status…)
   * and stamps `updatedAt` (BK-016). The patch is merged into the stored
   * record; `id` and `createdAt` cannot change. Needs a source with `save`.
   */
  async update(id: string, patch: Partial<Tenant>): Promise<Tenant> {
    assertValidTenantId(id, this.validateTenantId)
    if (!this.source.save) throw new TenantUpdateUnsupportedError()
    if (patch.id !== undefined && patch.id !== id) throw new TypeError('tenancy.update(): a tenant id cannot change')
    if (patch['status'] !== undefined && patch['status'] !== null && !TENANT_STATUSES.includes(patch['status'] as TenantStatus)) {
      throw new TypeError(`tenancy.update(): unknown status ${JSON.stringify(patch['status'])}`)
    }
    const existing = await this.source.find(id)
    if (!existing) throw new TenantNotFoundError(id)
    const { createdAt: _createdAt, updatedAt: _updatedAt, ...rest } = patch
    const next = stampDates(this.withCanonicalDomain({ ...existing, ...rest, id }), false)
    const saved = await this.source.save.call(this.source, next)
    await this.hooks?.emit('tenancy:updated', { tenant: saved })
    return saved
  }

  /** Persists a status transition, preferring the upsert when the source has one. */
  private async writeStatus(tenant: Tenant, status: TenantStatus): Promise<Tenant> {
    const write = this.source.save ?? this.source.create
    const next = stampDates({ ...tenant, status }, false)
    if (!write) return next
    return write.call(this.source, next)
  }

  /**
   * Identifies the request's tenant.
   *
   * **Authoritative resolvers first** (subdomain, domain, route — anything the
   * platform controls), in list order; the first ref that loads a tenant wins.
   * If any of them named a tenant and none loaded, the answer is **no tenant**:
   * the request does not fall through to a client-controlled resolver, so
   * `nosuch.app.com` + `x-tenant-id: globex` is not globex. Only when no
   * authoritative resolver named anything are the fallbacks (header, unmarked
   * custom resolvers) tried, in list order.
   *
   * A ref whose id fails the tenant-id grammar, or whose domain is not a
   * hostname, counts as not found — it never reaches the source.
   *
   * With `onConflict: 'error'` every resolver runs and two refs that load
   * DIFFERENT tenants throw `TenantResolutionConflictError` (400).
   */
  async resolve(request: ResolutionRequest): Promise<Tenant | null> {
    return (await this.resolveClaim(request)).tenant
  }

  /**
   * Like {@link resolve}, and also says whether an authoritative resolver
   * NAMED a tenant by id (`nosuch.example.com`, `/t/nosuch/...`) that does not
   * exist. That is not the same as "no tenant was named" (the apex): the
   * tenancy plugin answers the first with 404 on every route, so an unknown
   * subdomain never falls through to the central plane.
   */
  async resolveClaim(request: ResolutionRequest): Promise<{ tenant: Tenant | null; unknownTenant: boolean }> {
    const primary = this.resolvers.filter((r) => r.authoritative === true)
    const fallback = this.resolvers.filter((r) => r.authoritative !== true)
    if (this.resolution.onConflict === 'error') return this.resolveStrict(request, primary, fallback)

    let claimed = false
    let unknownTenant = false
    for (const resolver of primary) {
      const ref = await resolver(request)
      if (!ref) continue
      claimed = true
      const tenant = await this.load(ref)
      if (tenant) return { tenant, unknownTenant: false }
      if ('id' in ref) unknownTenant = true
    }
    if (claimed) return { tenant: null, unknownTenant }
    for (const resolver of fallback) {
      const ref = await resolver(request)
      if (!ref) continue
      const tenant = await this.load(ref)
      if (tenant) return { tenant, unknownTenant: false }
    }
    return { tenant: null, unknownTenant: false }
  }

  /** `onConflict: 'error'` — same precedence, but every resolver must agree. */
  private async resolveStrict(
    request: ResolutionRequest,
    primary: TenantResolver[],
    fallback: TenantResolver[],
  ): Promise<{ tenant: Tenant | null; unknownTenant: boolean }> {
    let claimed = false
    let unknownTenant = false
    let chosen: Tenant | null = null
    const ids = new Set<string>()
    for (const [resolvers, authoritative] of [[primary, true], [fallback, false]] as const) {
      for (const resolver of resolvers) {
        const ref = await resolver(request)
        if (!ref) continue
        const tenant = await this.load(ref)
        if (authoritative) claimed = true
        if (!tenant) {
          if (authoritative && 'id' in ref) unknownTenant = true
          continue
        }
        ids.add(tenant.id)
        if (!chosen && (authoritative || !claimed)) chosen = tenant
      }
    }
    if (ids.size > 1) throw new TenantResolutionConflictError([...ids])
    return { tenant: chosen, unknownTenant: chosen === null && unknownTenant }
  }

  /**
   * Runs `fn` inside the tenant's context (preserving the surrounding
   * context), emitting 'tenancy:switched' (`via: 'run'`) on the way in and
   * 'tenancy:exited' on the way out — also when `fn` throws.
   *
   * The id — given, or on the tenant object — must pass the tenant-id grammar
   * (`InvalidTenantIdError`, 400): it becomes a namespace segment in every
   * tenant-scoped package, so a hand-built `{ id: '../x' }` must never become
   * the context tenant.
   *
   * `{ serving: true }` refuses a tenant that cannot serve — the same check,
   * and the same errors, as the HTTP enricher ({@link assertTenantServing}:
   * `TenantNotReadyError` 503 for provisioning / failed / deleting,
   * `TenantSuspendedError` 403, `TenantStatusUnknownError` 500) — before the
   * context is entered and before any hook fires. Use it for everything that
   * acts for a tenant outside a request (a refresh by cookie, a job, a
   * command): only the enricher checks otherwise. Given an id, the status is
   * the one just loaded; given a tenant object, its own `status` is checked
   * (pass the id when the object may be stale).
   *
   * The default is the Tenancy's `servingByDefault`, `true`: every `run()`
   * checks, and `{ serving: false }` is the explicit way in for code that
   * must enter a tenant that is not ready (an app that needs the old,
   * unchecked default turns it off with `tenancyPlugin({ servingByDefault: false })`). The framework's own
   * lifecycle paths — `provision()`, `destroy()`, `forEach()` and the
   * `tenant:*` commands — always pass `{ serving: false }`.
   */
  async run<T>(tenantOrId: Tenant | string, fn: () => T | Promise<T>, options: TenantRunOptions = {}): Promise<T> {
    const id = typeof tenantOrId === 'string' ? tenantOrId : tenantOrId?.id
    assertValidTenantId(id, this.validateTenantId)
    const tenant =
      typeof tenantOrId === 'string' ? await this.source.find(tenantOrId) : tenantOrId
    if (!tenant) throw new TenantNotFoundError(tenantOrId as string)
    if (options.serving ?? this.servingByDefault) assertTenantServing(tenant)

    return runWithContext({ ...tryCtx(), tenant }, async () => {
      let failed = false
      try {
        await this.hooks?.emit('tenancy:switched', { tenant, via: 'run' })
        return await fn()
      } catch (error) {
        failed = true
        throw error
      } finally {
        try {
          await this.hooks?.emit('tenancy:exited', { tenant })
        } catch (error) {
          // Never mask the callback's own failure with a cleanup one.
          if (!failed) throw error
        }
      }
    })
  }

  /**
   * Runs `fn` once per tenant, with bounded concurrency — bulk maintenance.
   * Enters every tenant whatever its status, also under `servingByDefault`:
   * check `tenant.status` inside `fn` to skip the ones that are not serving.
   */
  async forEach(
    fn: (tenant: Tenant) => void | Promise<void>,
    options: { concurrency?: number } = {},
  ): Promise<void> {
    if (!this.source.list) {
      throw new TenantNotFoundError('(list not supported by this TenantSource)')
    }
    const tenants = await this.source.list()
    const concurrency = Math.max(1, options.concurrency ?? 5)
    let index = 0
    const workers = Array.from({ length: Math.min(concurrency, tenants.length) }, async () => {
      while (index < tenants.length) {
        const tenant = tenants[index++] as Tenant
        await this.run(tenant, () => fn(tenant), { serving: false })
      }
    })
    await Promise.all(workers)
  }

  /**
   * The id a resolver read, in the grammar's form — or null when it cannot
   * name a tenant. An id the grammar refuses as given but accepts lowercased
   * is folded: `X-Tenant-ID: ACME` or `/t/Acme/` names tenant `acme`, as an
   * oddly-cased Host already does for `subdomainResolver`. Folding only
   * happens when the raw id is refused, so a custom `validateTenantId` that
   * admits mixed-case legacy ids keeps them exact, and no two ids the grammar
   * accepts can ever be folded into each other.
   */
  private canonicalId(raw: string): string | null {
    if (this.validateTenantId(raw)) return raw
    const lower = raw.toLowerCase()
    return lower !== raw && this.validateTenantId(lower) ? lower : null
  }

  private async load(ref: TenantRef): Promise<Tenant | null> {
    if ('id' in ref) {
      // Client-supplied ids (`x-tenant-id: ../x`, a 10 KB string) never reach
      // the source: an id outside the grammar cannot name a tenant.
      if (typeof ref.id !== 'string') return null
      const id = this.canonicalId(ref.id)
      return id === null ? null : this.source.find(id)
    }
    if (!this.source.findByDomain || typeof ref.domain !== 'string') return null
    const domain = tryNormalizeDomain(ref.domain)
    return domain === null ? null : this.source.findByDomain(domain)
  }
}

/**
 * Stamps the record's reserved dates, as ISO 8601 strings (BK-016):
 * `createdAt` once, at creation — a value the caller gave is kept, e.g. when
 * importing tenants — and `updatedAt` on every write tenancy makes.
 */
function stampDates(tenant: Tenant, creating: boolean): Tenant {
  const now = new Date().toISOString()
  const given = tenant['createdAt']
  const createdAt = typeof given === 'string' && given !== '' ? given : creating ? now : given
  return { ...tenant, ...(createdAt !== undefined ? { createdAt } : {}), updatedAt: now } as Tenant
}

export const TENANCY = createToken<Tenancy>('tenancy')

/**
 * Whether this request must carry a tenant.
 *
 * Exported for tests; the path is compared without its query string, so
 * `/health` still matches `/health?probe=1`. Throws
 * {@link InvalidTenantMetaError} (500) for a `meta.tenant` other than `true`,
 * `false`, `'never'` or absent — never a silent fallback to `required`.
 */
export function isTenantRequired(
  required: TenancyPluginOptions['required'],
  url: string | undefined,
  meta?: Record<string, unknown> | undefined,
): boolean {
  // The route's own declaration wins over any app-wide default: `meta.tenant`
  // sits next to the handler, so a central route stays central through a
  // rename, and a reviewer sees the decision without opening the app config.
  const declared = meta?.['tenant']
  // Fail closed on a value tenancy does not know. The boot validator refuses
  // such a route on every adapter and in mcpPlugin; this guards a custom
  // driver that skipped `assertRouteMetaValid()` — falling back to `required`
  // would serve a typo of 'never' (a central-only route) on tenant hosts.
  if (tenantMetaProblem(declared) !== undefined) throw new InvalidTenantMetaError(declared)
  // 'never' is stricter than `false`: a central-only route not only runs
  // without a tenant, it refuses one (enforced by the enricher, not here).
  if (declared === false || declared === 'never') return false
  if (declared === true) return true
  if (!required) return false
  if (required === true) return true
  const path = pathOf(url)
  return !required.except.some((pattern) => {
    if (typeof pattern === 'string') return pattern === path
    // A /g or /y RegExp carries `lastIndex` between calls, so `test()` would
    // alternate true/false on the same path — an intermittent 404.
    pattern.lastIndex = 0
    return pattern.test(path)
  })
}

/**
 * The pathname, whatever shape the adapter reports.
 *
 * Fastify and Express give a path with its query (`/health?probe=1`); Hono
 * gives an absolute URL (`http://host/health`). Comparing the raw string would
 * quietly match on two adapters and never on the third.
 */
function pathOf(url: string | undefined): string {
  const raw = url ?? ''
  try {
    return new URL(raw).pathname
  } catch {
    return raw.split('?')[0] ?? ''
  }
}

/**
 * What `resolve()` does when resolvers name different tenants.
 *
 * - `'precedence'` (default) — authoritative resolvers win over fallbacks; among
 *   each group the first ref that loads a tenant wins. A client header that
 *   disagrees with the Host is ignored.
 * - `'error'` — every resolver runs, and two that load different tenants throw
 *   `TenantResolutionConflictError` (400). Costs one lookup per resolver.
 */
export type ResolverConflictPolicy = 'precedence' | 'error'

export interface TenancyPluginOptions {
  source: TenantSource
  /**
   * Authoritative resolvers (subdomain, domain, route, or `authoritative(fn)`)
   * run first; a tenant they name that does not exist resolves to NO tenant
   * rather than falling through. Fallbacks (header, unmarked custom resolvers)
   * run, in list order, only when no authoritative resolver named anything.
   */
  resolvers: TenantResolver[]
  /** See {@link ResolverConflictPolicy}. Default `'precedence'`. */
  onConflict?: ResolverConflictPolicy
  /**
   * Make `tenancy.run()` refuse a tenant that cannot serve unless the caller
   * passes `{ serving: false }`. Default `true` since 4.4 (#563); `false`
   * brings back the unchecked `run()` of 4.0–4.3.
   *
   * Without it only the HTTP enricher checks a tenant's status, so code that
   * acts for a tenant outside a request — a refresh by cookie, a queue job, a
   * scheduled task, a webhook delivery through `'tenancy:run'` — enters a
   * suspended, provisioning or deleting tenant. Turned on here, once, every
   * `run()` gets the enricher's check and errors (`TenantNotReadyError` 503,
   * `TenantSuspendedError` 403, `TenantStatusUnknownError` 500).
   *
   * The framework's lifecycle paths stay open: `provision()`, `destroy()`,
   * `forEach()` and the `tenant:*` commands enter with `{ serving: false }`.
   * Your own lifecycle code (a migration loop, a restore) does the same.
   */
  servingByDefault?: boolean
  /**
   * Reject requests without a tenant (404 `TENANCY_NOT_RESOLVED`). Default: false.
   *
   * `true` applies to every route, which is rarely what an app can live with:
   * a health check has no tenant to send, and neither does a landing page or a
   * public pricing endpoint. Pass `{ except }` to exempt those paths — exact
   * strings or regular expressions, matched against the path without its query
   * string.
   *
   * ```ts
   * required: { except: ['/', '/health', /^\/public\//] }
   * ```
   *
   * Exempting a path only lifts the tenant requirement. Auth, subscription and
   * every other guard still apply.
   *
   * A route can also declare this for itself, which overrides whatever is set
   * here — see `meta.tenant` on the route:
   *
   * ```ts
   * route({ method: 'GET', url: '/pricing', meta: { tenant: false }, handler })
   * ```
   *
   * `meta.tenant` takes three values:
   *
   * - `true` — the route needs a tenant (404 `TENANCY_NOT_RESOLVED` without one).
   * - `false` — the route works with or without one (account routes served on
   *   the apex and on tenant hosts alike).
   * - `'never'` — central plane only: when a tenant resolves, the request is
   *   answered with the same 404 an unmatched route gets, before any guard runs
   *   and without entering the tenant's context. Use it on the SaaS owner's
   *   console (`/platform/*`): plans, tenant approval, operator roles.
   *
   * Any other value refuses the boot with `HTTP_INVALID_ROUTE_META`.
   */
  required?: boolean | { except: (string | RegExp)[] }
  /**
   * What a request gets when an authoritative resolver names a tenant by id
   * that does not exist (`nosuch.example.com` with `subdomainResolver`,
   * `/t/nosuch/...` with `routeResolver`).
   *
   * - `'not-found'` (default) — 404 `TENANCY_NOT_RESOLVED` on every route,
   *   `meta.tenant: false` and `'never'` included. A host that claims to be a
   *   tenant's never serves the central plane.
   * - `'central'` — the request continues without a tenant, as on the apex
   *   (the behaviour before tenancy 4.5). Only routes that require a tenant
   *   answer 404.
   *
   * A subdomain the platform uses for itself (`admin.example.com`) is not a
   * tenant: exclude it in the resolver, `subdomainResolver({ base, exclude: ['admin'] })`.
   * A custom domain (`domainResolver`) that matches no tenant is not affected:
   * that resolver cannot tell your apex from an unknown host.
   */
  unknownTenant?: 'not-found' | 'central'
  /**
   * Per-tenant migration hook for `basalt tenant:migrate`. The framework iterates
   * tenants and runs this inside each one's context; you provide the DB-specific
   * work (e.g. `prisma migrate deploy` against the tenant's schema).
   */
  onMigrate?: (tenant: Tenant) => void | Promise<void>
  /** Per-tenant seed hook for `basalt tenant:seed`, run inside each tenant's context. */
  onSeed?: (tenant: Tenant) => void | Promise<void>
  /**
   * Brings a NEW tenant's storage into existence — create the schema or
   * database, then migrate it. Runs inside the new tenant's context, from
   * `tenancy.create()` and from `basalt tenant:create`, before anything can
   * route a request to it.
   *
   * This is what makes self-service signup work: a tenant created from an admin
   * panel has no operator standing by to run `basalt tenant:migrate`, and
   * without provisioning its first request hits storage that does not exist.
   *
   * ```ts
   * tenancyPlugin({
   *   source, resolvers,
   *   async onProvision(tenant) {
   *     const admin = new PrismaClient({ adapter })
   *     await provisionTenantSchema(admin, tenantSchema(tenant.id))
   *     await migrateTenants({
   *       tenants: [tenant.id],
   *       target: { mode: 'schema', url: process.env.DATABASE_URL!, provision: admin },
   *     })
   *   },
   * })
   * ```
   *
   * Make it idempotent (`CREATE SCHEMA IF NOT EXISTS`, `migrate deploy`): if it
   * throws, the tenant record already exists and a retry has to be able to
   * finish the job. Keep it quick, or hand the slow part to a queued job — this
   * runs inline, so an HTTP handler calling `create()` waits for it.
   */
  onProvision?: (tenant: Tenant) => void | Promise<void>
  /**
   * Tears a tenant's storage down — the counterpart to `onProvision`, and its
   * mirror image: `DROP SCHEMA`, delete the bucket prefix, drop the database.
   *
   * Runs inside the tenant's context, so a tenant-scoped client points at the
   * storage being removed. Make it idempotent (`DROP SCHEMA IF EXISTS`): if it
   * throws, the record survives marked `deleting` and a retry has to be able to
   * finish.
   *
   * Without it, `tenancy.destroy()` still removes the record — and says so, so
   * nobody discovers by accident that the schema is still there.
   */
  onDeprovision?: (tenant: Tenant) => void | Promise<void>
  /**
   * The address a new tenant is reachable at, applied by `tenancy.create()`
   * before the record is persisted.
   *
   * ```ts
   * canonicalDomain: (tenant) => `${tenant.id}.${process.env.APP_DOMAIN}`
   * ```
   *
   * Without it an application has to remember `domains` at every creation path
   * — public signup, an admin route, a seed script — and forgetting is silent:
   * `subdomainResolver` answers from the `Host`, so the firm works and the
   * table stays empty until somebody asks for a custom domain.
   *
   * Return `undefined` for a tenant that should have none.
   */
  canonicalDomain?: (tenant: Tenant) => string | undefined
  /**
   * When `onProvision` runs.
   *
   * `'inline'` (default) — `create()` waits for it, so the caller knows the
   * tenant is usable when it returns. Right for a schema and a few migrations.
   *
   * `'deferred'` — `create()` returns as soon as the record is written, marked
   * `provisioning`; the resolver answers **503** for that tenant until someone
   * calls `tenancy.provision(id)`. Use it when provisioning is slow enough to
   * outlive an HTTP request.
   *
   * Deferred does NOT schedule anything by itself, and deliberately so:
   * background work runs in another process, where a closure from this one
   * cannot reach. You dispatch the job and it calls back in:
   *
   * ```ts
   * const ProvisionTenant = defineJob({
   *   name: 'tenant.provision',
   *   handle: ({ id }: { id: string }) => ctx().container.get(TENANCY).provision(id),
   * })
   *
   * app.hooks.on('tenancy:created', …)          // fires when provisioning finishes
   * await tenancy.create({ id })                // returns immediately
   * await queue.dispatch(ProvisionTenant, { id })
   * ```
   *
   * That keeps `@basaltkit/queue` out of this package entirely — the app owns
   * the dispatch, and any scheduler works.
   */
  provision?: 'inline' | 'deferred'
  /**
   * The tenant-id grammar `tenancy.create()` (and `basalt tenant:create`)
   * enforces; an id it rejects throws `InvalidTenantIdError` (400) before
   * anything is written. `tenancy.run()` enforces it too, and a resolver ref
   * whose id fails it resolves to no tenant. Default {@link isValidTenantId}:
   * `/^[a-z0-9][a-z0-9_-]{0,62}$/`, minus the reserved id `global`.
   *
   * Tenant ids become namespace segments (`tenant:<id>:` cache keys,
   * `tenants/<id>/` storage paths, schema names), so keep any replacement free
   * of `:`, `/`, `\\`, `.`, whitespace and control characters. Pass the same
   * function to `new MemoryTenantSource({ validateTenantId })` if you use it.
   */
  validateTenantId?: (id: string) => boolean
}

/**
 * Enters a tenant for `fn` from background code: the function `tenancyPlugin`
 * publishes under the `'tenancy:run'` metadata key (a signal other packages
 * read, never an import of `TENANCY`). It is exactly `tenancy.run(tenantId, fn)`:
 * - throws `InvalidTenantIdError` for an id that fails the tenant-id grammar and
 *   `TenantNotFoundError` for a tenant the `TenantSource` does not know, before
 *   `fn` runs;
 * - emits `'tenancy:switched'` (`via: 'run'`) on the way in and
 *   `'tenancy:exited'` on the way out, so per-tenant resources (prismaPlugin's
 *   pooled client) are taken and given back;
 * - checks the tenant's `status` (unless `servingByDefault: false`): a
 *   suspended, provisioning or deleting tenant is refused with the enricher's
 *   errors;
 * - runs from the caller's current context — call it from
 *   `runWithContext({}, ...)` when the caller's ambient state must not leak in.
 *
 * Consumers declare this type structurally under the same name.
 */
export type TenantRunner = <T>(tenantId: string, fn: () => T | Promise<T>) => Promise<T>

export function tenancyPlugin(options: TenancyPluginOptions) {
  return definePlugin({
    name: 'basalt:tenancy',
    register({ container, hooks }) {
      container.singleton(
        TENANCY,
        () =>
          new Tenancy({
            source: options.source,
            resolvers: options.resolvers,
            hooks,
            ...(options.onProvision !== undefined ? { onProvision: options.onProvision } : {}),
            ...(options.provision !== undefined ? { provisionMode: options.provision } : {}),
            ...(options.onDeprovision !== undefined ? { onDeprovision: options.onDeprovision } : {}),
            ...(options.canonicalDomain !== undefined ? { canonicalDomain: options.canonicalDomain } : {}),
            ...(options.validateTenantId !== undefined ? { validateTenantId: options.validateTenantId } : {}),
            ...(options.onConflict !== undefined ? { onConflict: options.onConflict } : {}),
            ...(options.servingByDefault !== undefined ? { servingByDefault: options.servingByDefault } : {}),
          }),
      )
      registerTenantCommands(container, options)
      // Boot-time check of `meta.tenant` (every adapter runs the
      // `http:meta-validators` bucket over its routes). A typo such as
      // `tenant: 'none'` or `tenant: 'false'` would otherwise silently fall
      // back to the app-wide default — for a central-only route, that means
      // serving tenant hosts. Structural signature: no @basaltkit/http import.
      ensureMetadata(container).add(
        'http:meta-validators',
        ({ route }: { route: { meta?: Record<string, unknown> | undefined } }): string | undefined =>
          tenantMetaProblem(route.meta?.['tenant']),
      )
      // Marker other plugins read to adopt tenant-safe defaults (e.g.
      // @basaltkit/cache fails closed on a missing tenant scope when this app
      // is multi-tenant). String-keyed metadata — no package coupling.
      ensureMetadata(container).add('tenancy:active', true)
      // Signal (not an import) for background code in other packages to enter a
      // tenant the official way: id grammar, TenantSource lookup and the
      // 'tenancy:switched' (via: 'run') / 'tenancy:exited' pairing, so
      // prismaPlugin leases and releases the tenant's client. Runs from the
      // CALLER's current context (tenancy.run spreads tryCtx()); enter from
      // runWithContext({}) when the caller's ambient state must not leak in.
      const runInTenant: TenantRunner = (tenantId, fn) => container.get(TENANCY).run(tenantId, fn)
      ensureMetadata(container).add('tenancy:run', runInTenant)

      // Request enricher consumed by the HTTP adapter: resolves the tenant,
      // attaches it to the context and fires the switch hook.
      ensureMetadata(container).add(
        'http:enrichers',
        async ({
          request,
          context,
          route,
        }: {
          request: { headers?: ResolutionRequest['headers']; params?: unknown; url?: string }
          context: { tenant?: Tenant }
          container: unknown
          route?: { meta?: Record<string, unknown> | undefined }
        }) => {
          // Fail closed BEFORE resolving: an unknown meta.tenant (a route that
          // skipped the boot validator) must not run with or without a tenant.
          const declared = route?.meta?.['tenant']
          if (tenantMetaProblem(declared) !== undefined) throw new InvalidTenantMetaError(declared)
          const tenancy = container.get(TENANCY)
          const { tenant, unknownTenant } = await tenancy.resolveClaim({
            headers: request.headers ?? {},
            params: (request.params ?? {}) as Record<string, string>,
            ...(request.url !== undefined ? { url: request.url } : {}),
          })
          // A central-only route refuses a resolved tenant here, in the
          // enricher, because enrichers run before guards on every adapter:
          // the caller gets the plain "route not found" body, never a 401/403
          // that would confirm the route exists. The tenant is neither
          // attached nor announced (`tenancy:switched`), so nothing downstream
          // — a tenant-scoped db client, the audit chain — ever sees it.
          if (tenant && route?.meta?.['tenant'] === 'never') throw new CentralOnlyRouteError()
          // The platform's own address named a tenant (`nosuch.example.com`)
          // that does not exist. Answer 404 on EVERY route — `tenant: false`
          // and `'never'` included — rather than serve the central plane on a
          // host that claims to be a tenant's: otherwise POST /auth/login on
          // `nosuch.example.com` signs platform staff in.
          if (!tenant && unknownTenant && options.unknownTenant !== 'central') throw new TenancyNotResolvedError()
          if (!tenant) {
            if (isTenantRequired(options.required, request.url, route?.meta)) {
              throw new TenancyNotResolvedError()
            }
            return
          }
          // A tenant that is still provisioning (or failed) exists but cannot
          // serve. Without this the request would reach a schema that is not
          // there yet and die on a raw database error — the whole reason the
          // status exists. A suspended tenant is refused with 403, and a
          // status tenancy does not know fails closed rather than serving.
          assertTenantServing(tenant)
          context.tenant = tenant
          await hooks.emit('tenancy:switched', { tenant, via: 'http' })
        },
      )
    },
  })
}

type Io = {
  log(m: string): void
  error(m: string): void
  table(rows: Record<string, unknown>[]): void
  /** Optional: a non-interactive runner has no way to ask. */
  confirm?(question: string): Promise<boolean>
}
type CmdCtx = { container: Container; io: Io; args: string[]; flags: Record<string, string | boolean> }

/**
 * Registers `tenant:list|create|migrate|seed|run` into the CLI command bucket.
 * Registered structurally (no hard @basaltkit/cli dep). Commands resolve the
 * Tenancy service lazily so they use whatever source the app configured.
 */
function registerTenantCommands(container: Container, options: TenancyPluginOptions): void {
  const tenancy = () => container.get(TENANCY)
  const add = (command: {
    name: string
    description: string
    usage?: string
    flags?: Record<string, string>
    handle: (ctx: CmdCtx) => unknown
  }) =>
    ensureMetadata(container).add('commands', command)

  add({
    name: 'tenant:list',
    description: 'List all tenants',
    async handle({ io }) {
      if (!options.source.list) {
        io.error('The configured TenantSource does not implement list().')
        return 1
      }
      const tenants = await options.source.list()
      if (tenants.length === 0) {
        io.log('No tenants.')
        return
      }
      io.table(tenants.map((t) => ({ id: t.id, ...pickScalars(t) })))
    },
  })

  add({
    name: 'tenant:create',
    description: 'Create a tenant (and provision it, unless provisioning is deferred)',
    usage: '<id> [--name=…] [--<field>=…]',
    flags: { '--<field>=<value>': 'Any field of the tenant record, e.g. --name=Acme' },
    async handle({ io, args, flags }) {
      const id = args[0]
      if (!id) {
        io.error('Usage: basalt tenant:create <id> [--name=… --anyField=…]')
        return 1
      }
      // Checked here as well as in the service, so the CLI answers with a clean
      // line instead of a stack trace.
      if (!options.source.create && !options.source.save) {
        io.error(new TenantCreateUnsupportedError().message)
        return 1
      }
      const fields: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(flags)) fields[key] = value
      // Through the SERVICE, not the source: that is what runs `onProvision`
      // and emits `tenancy:created`, so this command and an admin panel calling
      // `tenancy.create()` produce an identical tenant.
      let tenant: Tenant
      try {
        tenant = await tenancy().create({ id, ...fields } as Tenant)
      } catch (error) {
        // An operator re-running the command is the common way to hit this; the
        // message already says what to do instead (`provision` for a failed one).
        if (error instanceof TenantAlreadyExistsError || error instanceof InvalidTenantIdError) {
          io.error(error.message)
          return 1
        }
        throw error
      }
      if (!options.onProvision) {
        io.log(`Created tenant "${tenant.id}". No onProvision hook configured — its storage was NOT created.`)
      } else if (tenant['status'] === 'provisioning') {
        // provision: 'deferred' — create() returned before onProvision ran, and
        // nothing here dispatches it: that is the app's job.
        io.log(
          `Created tenant "${tenant.id}" — provisioning is deferred, so it answers 503 until it runs. ` +
            `Dispatch your provisioning job, or run \`basalt tenant:provision ${tenant.id}\`.`,
        )
      } else {
        io.log(`Created and provisioned tenant "${tenant.id}".`)
      }
    },
  })

  add({
    name: 'tenant:provision',
    description: 'Finish or retry a tenant\'s provisioning (onProvision)',
    usage: '<id>',
    async handle({ io, args }) {
      const id = args[0]
      if (!id) {
        io.error('Usage: basalt tenant:provision <id>')
        return 1
      }
      if (!options.onProvision) {
        io.error('No provision hook configured. Pass tenancyPlugin({ onProvision: … }).')
        return 1
      }
      try {
        // Through the service: it runs onProvision in the tenant's context,
        // writes `ready` (or `failed`) and emits `tenancy:created`.
        await tenancy().provision(id)
      } catch (error) {
        if (
          error instanceof TenantNotFoundError ||
          error instanceof TenantNotProvisionableError ||
          error instanceof InvalidTenantIdError
        ) {
          io.error(error.message)
          return 1
        }
        // onProvision threw: provision() already marked the tenant `failed`.
        io.error(
          `Provisioning tenant "${id}" failed, and it is marked "failed": ` +
            `${error instanceof Error ? error.message : String(error)}. Fix the cause and re-run this command.`,
        )
        return 1
      }
      io.log(`Provisioned tenant "${id}".`)
    },
  })

  add({
    name: 'tenant:destroy',
    description: 'Remove a tenant and its storage (onDeprovision)',
    usage: '<id> [--force] [--yes]',
    flags: {
      '--yes': 'Skip the confirmation',
      '--force': 'Remove the record even if onDeprovision failed',
    },
    async handle({ io, args, flags }) {
      const id = args[0]
      if (!id) {
        io.error('Usage: basalt tenant:destroy <id> [--force] [--yes]')
        return 1
      }
      if (!options.source.delete) {
        io.error(new TenantDeleteUnsupportedError().message)
        return 1
      }
      if (!options.onDeprovision) {
        // Said before anything happens, not after. Removing the record while
        // the schema stays behind is a defensible thing to want and a terrible
        // thing to discover later.
        io.log('No onDeprovision hook configured — the tenant record will go, its storage will NOT.')
      }
      // Destroying a tenant is not undoable and not partial: unlike a failed
      // provision, there is no retry that brings the data back.
      if (flags['yes'] !== true) {
        if (!io.confirm) {
          // Nothing to ask with, so the flag is the only consent there can be.
          // Proceeding here would delete a tenant because a script ran.
          io.error('Refusing to destroy without confirmation. Re-run with --yes.')
          return 1
        }
        if (!(await io.confirm(`Destroy tenant "${id}" and its storage?`))) {
          io.log('Cancelled.')
          return
        }
      }
      // Through the SERVICE: that is what marks the tenant `deleting` first,
      // runs onDeprovision in its context, and emits `tenancy:destroyed`.
      await tenancy().destroy(id, { force: flags['force'] === true })
      io.log(`Destroyed tenant "${id}".`)
    },
  })

  const runHook = async (
    io: Io,
    only: string | undefined,
    hook: ((tenant: Tenant) => void | Promise<void>) | undefined,
    label: string,
  ): Promise<number | void> => {
    if (!hook) {
      io.error(`No ${label} hook configured. Pass tenancyPlugin({ on${label[0]!.toUpperCase()}${label.slice(1)}: … }).`)
      return 1
    }
    if (only) {
      const tenant = await options.source.find(only)
      if (!tenant) {
        io.error(`Tenant "${only}" not found.`)
        return 1
      }
      await tenancy().run(tenant, () => hook(tenant), { serving: false })
      io.log(`Ran ${label} for "${only}".`)
      return
    }
    let count = 0
    await tenancy().forEach(async (tenant) => {
      await hook(tenant)
      count++
    })
    io.log(`Ran ${label} for ${count} tenant(s).`)
  }

  add({
    name: 'tenant:migrate',
    description: 'Run the per-tenant migration hook (onMigrate)',
    usage: '[--tenant=<id>]',
    flags: { '--tenant=<id>': 'Only this tenant (default: every tenant)' },
    handle: ({ io, flags }) =>
      runHook(io, typeof flags['tenant'] === 'string' ? flags['tenant'] : undefined, options.onMigrate, 'migrate'),
  })

  add({
    name: 'tenant:seed',
    description: 'Run the per-tenant seed hook (onSeed)',
    usage: '[--tenant=<id>]',
    flags: { '--tenant=<id>': 'Only this tenant (default: every tenant)' },
    handle: ({ io, flags }) =>
      runHook(io, typeof flags['tenant'] === 'string' ? flags['tenant'] : undefined, options.onSeed, 'seed'),
  })

  add({
    name: 'tenant:run',
    description: "Run another command inside a tenant's context",
    usage: '<id> <command> [args] [--flags]',
    async handle({ container: c, io, args, flags }) {
      const [id, sub, ...rest] = args
      if (!id || !sub) {
        io.error('Usage: basalt tenant:run <tenantId> <command> [args…]')
        return 1
      }
      const tenant = await options.source.find(id)
      if (!tenant) {
        io.error(`Tenant "${id}" not found.`)
        return 1
      }
      const commands = ensureMetadata(c).get<{ name: string; handle: (ctx: CmdCtx) => unknown }>('commands')
      const target = commands.find((cmd) => cmd.name === sub)
      if (!target) {
        io.error(`Unknown command "${sub}". (tenant:run resolves plugin-registered commands.)`)
        return 1
      }
      // An operator naming a tenant explicitly: enter it whatever its status.
      return tenancy().run(tenant, () => target.handle({ container: c, io, args: rest, flags }), { serving: false })
    },
  })
}

/** Keeps only primitive tenant fields for the list table (drops objects/arrays). */
function pickScalars(tenant: Tenant): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {}
  for (const [key, value] of Object.entries(tenant)) {
    if (key === 'id') continue
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') out[key] = value
  }
  return out
}

export {
  CustomDomains,
  MemoryDomainStore,
  normalizeDomain,
  tryNormalizeDomain,
  findByVerifiedDomain,
  DEFAULT_CLAIM_TTL_MS,
  InvalidDomainError,
  DomainReservedError,
  DomainTakenError,
  DomainNotFoundError,
  DomainForbiddenError,
  type CustomDomain,
  type DomainStore,
  type DnsVerification,
  type CustomDomainsOptions,
  type DomainReverification,
  type DomainReverifyStatus,
  type DomainReverifySummary,
} from './custom-domains.js'
