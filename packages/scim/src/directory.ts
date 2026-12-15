import { randomUUID } from 'node:crypto'
import { tryCtx } from '@basaltkit/core'
import { equalityOf, matchesScimFilter, type ScimFilter } from './filter.js'
import { ScimError, type ScimGroup, type ScimGroupInput, type ScimUser, type ScimUserInput } from './types.js'

/** A page request: `startIndex` is 1-based (RFC 7644 §3.4.2.4). */
export interface ScimListQuery {
  filter?: ScimFilter
  startIndex: number
  count: number
}

export interface ScimPage<T> {
  totalResults: number
  resources: T[]
}

/**
 * Where provisioned people (and, optionally, groups) live — the app's side of
 * SCIM. The routes handle the protocol (filters parsed, PATCH applied, paging,
 * errors, `meta`); a directory only stores and finds. Every call runs inside
 * the request, so `ctx().tenant` is the tenant whose identity provider is
 * calling: scope every read and write to it.
 *
 * Throw `ScimError.conflict()` for a duplicate `userName` (409 `uniqueness`).
 * A directory that cannot evaluate a filter throws a 400 `invalidFilter`
 * `ScimError`; `equalityOf(filter, ['userName', 'externalId'])` gives the
 * `attr eq "value"` lookups identity providers send.
 */
export interface ScimDirectory {
  listUsers(query: ScimListQuery): Promise<ScimPage<ScimUser>>
  getUser(id: string): Promise<ScimUser | null>
  createUser(input: ScimUserInput): Promise<ScimUser>
  /** Replaces the user (PUT, and PATCH after the operations are applied). `null` when there is no such user. */
  replaceUser(id: string, input: ScimUserInput): Promise<ScimUser | null>
  /** `false` when there is no such user. Many identity providers deactivate (`active: false`) instead. */
  deleteUser(id: string): Promise<boolean>
  /** Optional: without it, `/Groups` answers 501 and the service provider config says so. */
  groups?: ScimGroupDirectory
}

export interface ScimGroupDirectory {
  list(query: ScimListQuery): Promise<ScimPage<ScimGroup>>
  get(id: string): Promise<ScimGroup | null>
  create(input: ScimGroupInput): Promise<ScimGroup>
  replace(id: string, input: ScimGroupInput): Promise<ScimGroup | null>
  delete(id: string): Promise<boolean>
}

const tenantKey = (): string => {
  const tenant = (tryCtx() as { tenant?: { id?: string } } | undefined)?.tenant?.id
  return tenant ?? ''
}

function page<T>(items: T[], query: ScimListQuery): ScimPage<T> {
  const matched = query.filter ? items.filter((item) => matchesScimFilter(item, query.filter!)) : items
  const start = Math.max(1, query.startIndex) - 1
  return { totalResults: matched.length, resources: matched.slice(start, start + query.count) }
}

/**
 * A directory in process memory, per tenant (`ctx().tenant`) — for tests and
 * development, and the reference for what the routes expect of a directory.
 * Filters are evaluated in memory. `onChange` sees every write, so a test can
 * mirror users into an auth store.
 */
export class MemoryScimDirectory implements ScimDirectory {
  private readonly users = new Map<string, Map<string, ScimUser>>()
  private readonly groupStore = new Map<string, Map<string, ScimGroup>>()
  readonly groups: ScimGroupDirectory

  constructor(private readonly now: () => Date = () => new Date()) {
    this.groups = {
      list: async (query) => page([...this.groupsOf().values()].map(clone), query),
      get: async (id) => {
        const group = this.groupsOf().get(id)
        return group ? clone(group) : null
      },
      create: async (input) => {
        const groups = this.groupsOf()
        if ([...groups.values()].some((g) => g.displayName.toLowerCase() === input.displayName.toLowerCase())) throw ScimError.conflict()
        const at = this.now().toISOString()
        const group: ScimGroup = { ...clone(input), id: randomUUID(), meta: { created: at, lastModified: at, version: version(1) } }
        groups.set(group.id, group)
        return clone(group)
      },
      replace: async (id, input) => {
        const groups = this.groupsOf()
        const current = groups.get(id)
        if (!current) return null
        if ([...groups.values()].some((g) => g.id !== id && g.displayName.toLowerCase() === input.displayName.toLowerCase())) throw ScimError.conflict()
        const group: ScimGroup = { ...clone(input), id, meta: { ...current.meta, lastModified: this.now().toISOString(), version: bump(current.meta?.version) } }
        groups.set(id, group)
        return clone(group)
      },
      delete: async (id) => this.groupsOf().delete(id),
    }
  }

  private usersOf(): Map<string, ScimUser> {
    const key = tenantKey()
    let users = this.users.get(key)
    if (!users) this.users.set(key, (users = new Map()))
    return users
  }

  private groupsOf(): Map<string, ScimGroup> {
    const key = tenantKey()
    let groups = this.groupStore.get(key)
    if (!groups) this.groupStore.set(key, (groups = new Map()))
    return groups
  }

  private withGroups(user: ScimUser): ScimUser {
    const groups = [...this.groupsOf().values()]
      .filter((g) => g.members.some((m) => m.value === user.id))
      .map((g) => ({ value: g.id, display: g.displayName }))
    return { ...clone(user), ...(groups.length ? { groups } : {}) }
  }

  async listUsers(query: ScimListQuery): Promise<ScimPage<ScimUser>> {
    // The common lookup goes straight to the record, like an indexed query would.
    const lookup = equalityOf(query.filter, ['userName', 'externalId', 'id'])
    const users = [...this.usersOf().values()]
    const candidates = lookup
      ? users.filter((u) => {
          const value = u[lookup.attribute]
          return typeof value === 'string' && (lookup.attribute === 'userName' ? value.toLowerCase() === lookup.value.toLowerCase() : value === lookup.value)
        })
      : users
    return page(candidates.map((u) => this.withGroups(u)), lookup ? { startIndex: query.startIndex, count: query.count } : query)
  }

  async getUser(id: string): Promise<ScimUser | null> {
    const user = this.usersOf().get(id)
    return user ? this.withGroups(user) : null
  }

  async createUser(input: ScimUserInput): Promise<ScimUser> {
    const users = this.usersOf()
    if ([...users.values()].some((u) => u.userName.toLowerCase() === input.userName.toLowerCase())) throw ScimError.conflict()
    const at = this.now().toISOString()
    const user: ScimUser = { ...clone(input), id: randomUUID(), meta: { created: at, lastModified: at, version: version(1) } }
    users.set(user.id, user)
    return this.withGroups(user)
  }

  async replaceUser(id: string, input: ScimUserInput): Promise<ScimUser | null> {
    const users = this.usersOf()
    const current = users.get(id)
    if (!current) return null
    if ([...users.values()].some((u) => u.id !== id && u.userName.toLowerCase() === input.userName.toLowerCase())) throw ScimError.conflict()
    const user: ScimUser = { ...clone(input), id, meta: { ...current.meta, lastModified: this.now().toISOString(), version: bump(current.meta?.version) } }
    users.set(id, user)
    return this.withGroups(user)
  }

  async deleteUser(id: string): Promise<boolean> {
    const deleted = this.usersOf().delete(id)
    if (deleted) for (const group of this.groupsOf().values()) group.members = group.members.filter((m) => m.value !== id)
    return deleted
  }
}

const clone = <T>(value: T): T => structuredClone(value)
const version = (n: number): string => `W/"${n}"`
const bump = (current: string | undefined): string => version((Number(/(\d+)/.exec(current ?? '')?.[1] ?? 0) || 0) + 1)
