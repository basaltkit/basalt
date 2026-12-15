import { randomUUID } from 'node:crypto'
import type { ScheduleLock } from './index.js'
import type { ReconcilerLock } from './reconciler.js'

/**
 * Ready-made cross-replica locks for `.onOneServer()` entries and
 * `defineReconciler({ lock })`. Each lock is BOTH a {@link ScheduleLock} and a
 * {@link ReconcilerLock}: `acquire` is atomic (exactly one replica wins until
 * the TTL lapses) and `release` frees only a key this process holds — a run
 * that outlived its TTL never deletes the lock a newer holder took.
 *
 * Neither lock adds a dependency: they take the client you already have.
 */
export type DistributedLock = ScheduleLock & ReconcilerLock

/** The slice of an ioredis client the lock uses (`set … PX … NX` and `eval`). */
export interface RedisLockClient {
  set(key: string, value: string, px: 'PX', ttlMs: number, nx: 'NX'): Promise<unknown>
  eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>
}

export interface RedisScheduleLockOptions {
  /** Key prefix. Default none — the scheduler's keys already start with `basalt:schedule:`. */
  prefix?: string
}

const RELEASE_SCRIPT = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end"

/**
 * A lock on Redis — `SET key owner PX ttl NX`, released with a compare-and-delete
 * script. Pass an ioredis client (`new Redis(process.env.REDIS_URL)`), the one
 * your cache or queue already uses.
 *
 * ```ts
 * schedulerPlugin({ lock: redisScheduleLock(redis) })
 * ```
 */
export function redisScheduleLock(redis: RedisLockClient, options: RedisScheduleLockOptions = {}): DistributedLock {
  if (typeof redis?.set !== 'function' || typeof redis.eval !== 'function') {
    throw new TypeError('redisScheduleLock: pass an ioredis client (it needs `set` and `eval`)')
  }
  const prefix = options.prefix ?? ''
  const owner = randomUUID()
  return {
    async acquire(key, ttlMs) {
      return (await redis.set(prefix + key, owner, 'PX', Math.max(1, Math.ceil(ttlMs)), 'NX')) === 'OK'
    },
    async release(key) {
      await redis.eval(RELEASE_SCRIPT, 1, prefix + key, owner)
    },
  }
}

/**
 * Runs one SQL statement and returns how many rows it changed. Adapt your
 * driver: Prisma's `$executeRawUnsafe(sql, ...params)` already has this shape,
 * `pg` is `(sql, params) => pool.query(sql, params).then((r) => r.rowCount ?? 0)`,
 * `node:sqlite` is `(sql, params) => Number(db.prepare(sql).run(...params).changes)`.
 */
export type SqlExecute = (sql: string, params: unknown[]) => Promise<number> | number

export interface SqlScheduleLockOptions {
  /** Runs a statement, returns the number of affected rows. */
  execute: SqlExecute
  /** `postgres` (`$1` placeholders — also CockroachDB) or `sqlite` (`?`). Default `postgres`. */
  dialect?: 'postgres' | 'sqlite'
  /** Table name (create it with {@link scheduleLockTableSql}). Default `basalt_schedule_locks`. */
  table?: string
  /** Clock, for tests. Default `Date.now`. Replicas should run NTP: expiry compares wall clocks. */
  now?: () => number
}

const SAFE_TABLE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/

function tableName(table: string | undefined): string {
  const name = table ?? 'basalt_schedule_locks'
  if (!SAFE_TABLE.test(name)) throw new TypeError(`sqlScheduleLock: invalid table name "${name}"`)
  return name
}

/**
 * The table a SQL lock needs — run it once, in a migration:
 * `CREATE TABLE IF NOT EXISTS basalt_schedule_locks (key, owner, expires_at)`.
 * `expires_at` is epoch milliseconds (a BIGINT), so the database's timezone
 * never matters.
 */
export function scheduleLockTableSql(options: { table?: string; dialect?: 'postgres' | 'sqlite' } = {}): string {
  const table = tableName(options.table)
  const bigint = options.dialect === 'sqlite' ? 'INTEGER' : 'BIGINT'
  return `CREATE TABLE IF NOT EXISTS ${table} (key VARCHAR(255) PRIMARY KEY, owner VARCHAR(64) NOT NULL, expires_at ${bigint} NOT NULL)`
}

/**
 * A lock on a SQL table — for an app that runs Postgres (or SQLite on one
 * machine) and no Redis. One atomic upsert takes a free or expired key:
 * `INSERT … ON CONFLICT (key) DO UPDATE … WHERE expires_at <= now`, which
 * changes exactly one row for the winner and none for the others.
 *
 * ```ts
 * schedulerPlugin({ lock: sqlScheduleLock({ execute: (sql, params) => prisma.$executeRawUnsafe(sql, ...params) }) })
 * ```
 */
export function sqlScheduleLock(options: SqlScheduleLockOptions): DistributedLock {
  if (typeof options?.execute !== 'function') throw new TypeError('sqlScheduleLock: `execute` must be a function')
  const table = tableName(options.table)
  const p = options.dialect === 'sqlite' ? () => '?' : (n: number) => `$${n}`
  const now = options.now ?? Date.now
  const owner = randomUUID()
  const acquireSql =
    `INSERT INTO ${table} (key, owner, expires_at) VALUES (${p(1)}, ${p(2)}, ${p(3)}) ` +
    `ON CONFLICT (key) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at ` +
    `WHERE ${table}.expires_at <= ${p(4)}`
  const releaseSql = `DELETE FROM ${table} WHERE key = ${p(1)} AND owner = ${p(2)}`
  return {
    async acquire(key, ttlMs) {
      const at = now()
      const changed = await options.execute(acquireSql, [key, owner, at + Math.max(1, Math.ceil(ttlMs)), at])
      return Number(changed) === 1
    },
    async release(key) {
      await options.execute(releaseSql, [key, owner])
    },
  }
}
