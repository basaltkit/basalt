/**
 * An id for a record the caller did not name.
 *
 * NOT `node:crypto`. This package is the engine two React bindings render, so
 * its destination is the browser; a Node builtin here fails the bundler
 * outright, and every consuming app had to alias it away.
 *
 * NOT `crypto.randomUUID()` on its own either. That needs a **secure context**
 * and is undefined on plain http — which is exactly how a developer reaches a
 * dev server from a phone on the local network. Swapping one unavailable API
 * for another moves the failure instead of fixing it.
 *
 * So: the real thing where it exists, and a counter where it does not. This is
 * an in-memory source for development and tests — ids have to be unique within
 * one process, and nothing more. Anything durable brings its own.
 */
let counter = 0
const nextId = (): string =>
  globalThis.crypto?.randomUUID?.() ?? `mem-${Date.now().toString(36)}-${(counter += 1)}`

export interface ListParams {
  page?: number
  pageSize?: number
  /** Free-text search across string fields. */
  search?: string
  /**
   * Exact-match filters, `{ teamId: 't1' }`. A data source over an API maps
   * them to its query string; {@link scopedDataSource} sets them.
   */
  filters?: Record<string, string | number | boolean>
}

/**
 * The data contract an admin UI drives. Implement it over the @basaltkit/sdk
 * client for a real backend, or use memoryDataSource for tests and demos.
 */
export interface AdminDataSource<T = Record<string, unknown>> {
  list(params?: ListParams): Promise<T[]>
  get(id: string): Promise<T | null>
  create(input: Record<string, unknown>): Promise<T>
  update(id: string, input: Record<string, unknown>): Promise<T | null>
  remove(id: string): Promise<boolean>
}

/** In-memory data source — tests, demos and local prototyping. */
export function memoryDataSource<T extends { id: string }>(seed: T[] = []): AdminDataSource<T> {
  const items = new Map<string, T>(seed.map((item) => [item.id, item]))

  return {
    async list(params) {
      let rows = [...items.values()]
      const filters = Object.entries(params?.filters ?? {})
      if (filters.length > 0) rows = rows.filter((row) => filters.every(([k, v]) => (row as Record<string, unknown>)[k] === v))
      if (params?.search) {
        const needle = params.search.toLowerCase()
        rows = rows.filter((row) =>
          Object.values(row as Record<string, unknown>).some(
            (value) => typeof value === 'string' && value.toLowerCase().includes(needle),
          ),
        )
      }
      const page = Math.max(1, params?.page ?? 1)
      const size = params?.pageSize ?? rows.length
      return rows.slice((page - 1) * size, (page - 1) * size + size)
    },
    async get(id) {
      return items.get(id) ?? null
    },
    async create(input) {
      const id = typeof input['id'] === 'string' ? (input['id'] as string) : nextId()
      const item = { ...input, id } as T
      items.set(id, item)
      return item
    },
    async update(id, input) {
      const existing = items.get(id)
      if (!existing) return null
      const updated = { ...existing, ...input, id } as T
      items.set(id, updated)
      return updated
    },
    async remove(id) {
      return items.delete(id)
    },
  }
}

/**
 * A data source narrowed to the rows that match `scope` — the detail of one
 * master record (`{ teamId: 't1' }`):
 *
 * - `list` passes the scope as `filters` AND drops any row outside it, so a
 *   backend that ignores the filter still shows no other parent's rows;
 * - `create` sets the scope's fields, whatever the input says;
 * - `update` keeps them (a row cannot be moved to another parent from here);
 * - `get`, `update` and `remove` answer `null`/`false` for a row outside the
 *   scope, as if it did not exist.
 *
 * It is a UI convenience, not authorization: the API must still check that
 * the caller may touch the parent and its children.
 */
export function scopedDataSource<T>(
  source: AdminDataSource<T>,
  scope: Record<string, string | number | boolean>,
): AdminDataSource<T> {
  const entries = Object.entries(scope)
  if (entries.length === 0) throw new TypeError('scopedDataSource: the scope is empty')
  const inScope = (row: T | null): row is T =>
    row !== null && typeof row === 'object' && entries.every(([k, v]) => (row as Record<string, unknown>)[k] === v)
  const get = async (id: string): Promise<T | null> => {
    const row = await source.get(id)
    return inScope(row) ? row : null
  }
  return {
    async list(params) {
      const rows = await source.list({ ...params, filters: { ...params?.filters, ...scope } })
      return rows.filter(inScope)
    },
    get,
    async create(input) {
      return source.create({ ...input, ...scope })
    },
    async update(id, input) {
      if (!(await get(id))) return null
      return source.update(id, { ...input, ...scope })
    },
    async remove(id) {
      if (!(await get(id))) return false
      return source.remove(id)
    },
  }
}
