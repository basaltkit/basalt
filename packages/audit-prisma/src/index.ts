import {
  AUDIT_SCAN_PAGE,
  assertAuditLimit,
  assertAuditQuery,
  AuditChainConflictError,
  auditChainKey,
  AuditRedactionConflictError,
  type AuditRedactionMarker,
  AuditRedactionRefusedError,
  type AuditRedactionWrite,
  AuditEntryNotFoundError,
  assertSealBatch,
  type AuditQuarantineResult,
  type AuditQuarantineStore,
  type AuditSealLinker,
  type AuditStagedEntry,
  type AuditStagedStats,
  type AuditStagingStore,
  auditStableJson,
  parseAuditHash,
  type AuditChainHead,
  type AuditChainRange,
  type AuditEntry,
  type AuditQuery,
  type AuditStore,
  type AuditUnchainedRange,
  exactEventMatch,
  parseAuditChainKey,
  patternMatches,
} from '@basaltkit/audit'
import {
  assertColumnLengths,
  type ColumnLimits,
  MYSQL_MEDIUMTEXT,
  MYSQL_TEXT,
  MYSQL_VARCHAR_DEFAULT as V,
  resolveColumnLimits,
} from './column-limits.js'

export { ColumnLengthError, type ColumnLimit, type ColumnLimits } from './column-limits.js'

const PKG = '@basaltkit/audit-prisma'

/**
 * Prisma-backed implementation of the `@basaltkit/audit` `AuditStore` for
 * production databases (PostgreSQL, MySQL, …). Append-only by contract — the
 * one in-place change is `redact()`, an attested erasure. Bring
 * your generated `PrismaClient` with the `AuditEntry` model (see the bundled
 * `prisma/schema.prisma`). The production counterpart to `@basaltkit/audit-sqlite`.
 */

interface PAuditEntry {
  id: string
  source: string
  event: string
  payload: string | null
  actorId: string | null
  tenantId: string | null
  requestId: string | null
  at: Date
  // Added in @basaltkit/audit-prisma 1.2 — absent on clients generated from an
  // older schema, NULL on rows written before integrity/request capture was on.
  chain?: string | null
  seq?: number | null
  prevHash?: string | null
  hash?: string | null
  ip?: string | null
  userAgent?: string | null
  // Added in @basaltkit/audit-prisma 2.1 — the marker of an attested erasure.
  redaction?: string | null
  redactedBy?: string | null
  /** v3 hashes only (`integrity.erasable`). */
  nonce?: string | null
  // Added in @basaltkit/audit-prisma 2.3 — what the entry is about (optional).
  subjectType?: string | null
  subjectId?: string | null
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export interface PrismaAuditClient {
  auditEntry: {
    findMany(a: any): Promise<PAuditEntry[]>
    create(a: any): Promise<PAuditEntry>
    /** Used by `verify()` to count unchained legacy rows (every generated client has it). */
    count?(a: any): Promise<number>
    /** Used by `get()` (falls back to `findMany`). Every generated client has it. */
    findUnique?(a: any): Promise<PAuditEntry | null>
    /** Used by `redact()`. Every generated client has it. */
    updateMany?(a: any): Promise<{ count: number }>
  }
  /** Interactive transaction, used by `redact()`. Every generated client has it. */
  $transaction?(fn: (tx: any) => Promise<any>, options?: any): Promise<any>
  /** Raw statement, used by `lockChain()` inside a caller's transaction. Every generated client has it. */
  $executeRawUnsafe?(query: string, ...values: any[]): Promise<number>
  /** Raw query, used by the deferred sealer (`audit_seal`, the try-lock). Every generated client has it. */
  $queryRawUnsafe?(query: string, ...values: any[]): Promise<any[]>
  /** chaining: 'deferred' — the staging table (model `AuditStaged`). */
  auditStaged?: {
    createMany(a: any): Promise<{ count: number }>
    findMany(a: any): Promise<PAuditStaged[]>
    findUnique?(a: any): Promise<PAuditStaged | null>
    aggregate?(a: any): Promise<any>
    deleteMany?(a: any): Promise<{ count: number }>
  }
  /** chaining: 'deferred' — the owner's quarantine record (model `AuditStagedQuarantine`). */
  auditStagedQuarantine?: {
    create(a: any): Promise<unknown>
  }
}

interface PAuditStaged {
  pos: bigint | number | string
  id: string
  chain: string
  source: string
  event: string
  payload: string | null
  actorId: string | null
  tenantId: string | null
  requestId: string | null
  at: Date
  ip: string | null
  userAgent: string | null
  subjectType?: string | null
  subjectId?: string | null
  mac: string
  stagedAt: Date
}

const toStaged = (r: PAuditStaged): AuditStagedEntry => ({
  id: r.id,
  source: r.source as AuditEntry['source'],
  event: r.event,
  payload: r.payload === null ? undefined : (JSON.parse(r.payload) as unknown),
  actorId: r.actorId ?? undefined,
  tenantId: r.tenantId ?? undefined,
  requestId: r.requestId ?? undefined,
  at: r.at.getTime(),
  ...(r.ip != null ? { ip: r.ip } : {}),
  ...(r.userAgent != null ? { userAgent: r.userAgent } : {}),
  ...(r.subjectType != null ? { subjectType: r.subjectType } : {}),
  ...(r.subjectId != null ? { subjectId: r.subjectId } : {}),
  mac: r.mac,
  stagedAt: r.stagedAt.getTime(),
  pos: String(r.pos),
})

/** The advisory-lock key pair of a chain: the same for the sealer, `audit_seal`, `lockChain` and `redact`. */
const LOCK_CLASS = 1096114543
/* eslint-enable @typescript-eslint/no-explicit-any */

const at = (n: number): Date => new Date(n)

/**
 * The redaction marker of a row, or `undefined` when it has none. A half-set
 * or unparsable marker is returned malformed rather than dropped, so
 * `verify()` fails closed (`redaction-mismatch`) instead of silently reading
 * the row as unredacted.
 */
function toMarker(r: PAuditEntry): AuditRedactionMarker | undefined {
  if (r.redaction == null && r.redactedBy == null) return undefined
  let erased: unknown
  try {
    erased = r.redaction == null ? undefined : (JSON.parse(r.redaction) as unknown)
  } catch {
    erased = undefined
  }
  return { ...(erased !== null && typeof erased === 'object' ? erased : {}), attestationId: r.redactedBy } as AuditRedactionMarker
}

const toEntry = (r: PAuditEntry): AuditEntry => {
  const redaction = toMarker(r)
  return {
    id: r.id,
    source: r.source as AuditEntry['source'],
    event: r.event,
    payload: r.payload === null ? undefined : (JSON.parse(r.payload) as unknown),
    actorId: r.actorId ?? undefined,
    tenantId: r.tenantId ?? undefined,
    requestId: r.requestId ?? undefined,
    at: r.at.getTime(),
    ...(r.ip != null ? { ip: r.ip } : {}),
    ...(r.userAgent != null ? { userAgent: r.userAgent } : {}),
    ...(r.seq != null ? { seq: r.seq } : {}),
    ...(r.prevHash != null ? { prevHash: r.prevHash } : {}),
    ...(r.hash != null ? { hash: r.hash } : {}),
    ...(r.nonce != null ? { nonce: r.nonce } : {}),
    ...(r.subjectType != null ? { subjectType: r.subjectType } : {}),
    ...(r.subjectId != null ? { subjectId: r.subjectId } : {}),
    ...(redaction !== undefined ? { redaction } : {}),
  }
}

/**
 * A unique violation (`P2002`) on the `(chain, seq)` constraint — another
 * replica extended the chain first. Prisma reports the target as field names
 * or as the constraint/index name depending on the database, so either form is
 * matched; a violation naming only another field (the primary key) is not one.
 */
function isChainConflict(error: unknown): boolean {
  const e = error as { code?: unknown; meta?: { target?: unknown } } | null
  if (e?.code !== 'P2002') return false
  const target = e.meta?.target
  if (target === undefined) return true
  const text = Array.isArray(target) ? target.join(',') : String(target)
  return /chain|seq/i.test(text)
}

/**
 * The database has no `pg_advisory_xact_lock` (MySQL, SQLite): Prisma reports
 * an unknown function as a raw-query failure (`P2010`) whose message names it.
 */
function isMissingAdvisoryLock(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown } | null
  const message = typeof e?.message === 'string' ? e.message : ''
  return /pg_advisory_xact_lock|hashtext/i.test(message) && !/deadlock/i.test(message)
}

/** The `AuditEntry` columns the store writes as strings. */
export type AuditColumn =
  | 'id'
  | 'source'
  | 'event'
  | 'payload'
  | 'actorId'
  | 'tenantId'
  | 'requestId'
  | 'ip'
  | 'userAgent'
  | 'chain'
  | 'prevHash'
  | 'hash'
  | 'redaction'
  | 'redactedBy'
  | 'nonce'
  | 'subjectType'
  | 'subjectId'

export type AuditColumnLimits = ColumnLimits<{ AuditEntry: AuditColumn }>

/**
 * The capacities of the bundled `schema.mysql.prisma` — what `columnLimits:
 * 'mysql'` selects. Spread it to override one column after widening it.
 */
export const auditMysqlColumnLimits: AuditColumnLimits = {
  AuditEntry: {
    id: V,
    source: V,
    event: V,
    payload: MYSQL_MEDIUMTEXT,
    actorId: V,
    tenantId: V,
    requestId: V,
    ip: V,
    userAgent: MYSQL_TEXT,
    chain: V,
    prevHash: V,
    hash: V,
    redaction: MYSQL_TEXT,
    redactedBy: V,
    nonce: V,
    subjectType: V,
    subjectId: V,
  },
}

export interface PrismaAuditStoreOptions {
  /**
   * Refuse (throw `ColumnLengthError`) a value longer than its column instead
   * of letting the database truncate it — on MySQL outside strict mode a
   * truncated payload or hash silently breaks the hash chain. `'mysql'` uses
   * the limits of the bundled `schema.mysql.prisma`; pass an object for a
   * schema of your own. Default: unchecked (PostgreSQL and SQLite store any
   * length).
   */
  columnLimits?: 'mysql' | AuditColumnLimits
}

export class PrismaAuditStore implements AuditStore, AuditStagingStore, AuditQuarantineStore {
  private readonly limits: AuditColumnLimits | undefined
  /** Set once the database refused the PostgreSQL advisory lock (MySQL, SQLite). */
  private advisoryLock: { supported: boolean } = { supported: true }

  constructor(
    private readonly client: PrismaAuditClient,
    private readonly options: PrismaAuditStoreOptions = {},
  ) {
    this.limits = resolveColumnLimits(PKG, options.columnLimits, auditMysqlColumnLimits)
  }

  /**
   * This store over the caller's transaction client — what
   * `audit.record(event, payload, { tx })` writes through, so the entry
   * commits or rolls back with the caller's own writes (BK-U21).
   */
  inTransaction(tx: unknown): PrismaAuditStore {
    const client = tx as PrismaAuditClient | null
    if (client === null || typeof client !== 'object' || typeof client.auditEntry?.create !== 'function') {
      throw new TypeError(`${PKG}: inTransaction needs the Prisma transaction client (the \`tx\` of $transaction(async (tx) => ...))`)
    }
    const store = new PrismaAuditStore(client, this.options)
    store.advisoryLock = this.advisoryLock
    return store
  }

  /**
   * Inside a caller's transaction: a PostgreSQL transaction-scoped advisory
   * lock on the chain, so two transactions extending the same chain take
   * turns instead of both linking after the same head. Released at COMMIT or
   * ROLLBACK. On a database without advisory locks (MySQL, SQLite: a failed
   * statement there does not abort the transaction) it is skipped from then
   * on, and the `(chain, seq)` unique constraint alone refuses a duplicate link.
   */
  async lockChain(tenantId: string | undefined): Promise<void> {
    if (!this.advisoryLock.supported || typeof this.client.$executeRawUnsafe !== 'function') return
    try {
      await this.client.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(${LOCK_CLASS}, hashtext($1))`, auditChainKey(tenantId))
    } catch (error) {
      if (!isMissingAdvisoryLock(error)) throw error
      this.advisoryLock.supported = false
    }
  }

  // ─── chaining: 'deferred' (RFC 0006, PostgreSQL) ──────────────────────────

  private staging(client: PrismaAuditClient = this.client): NonNullable<PrismaAuditClient['auditStaged']> {
    if (client.auditStaged === undefined || typeof client.auditStaged.createMany !== 'function') {
      throw new TypeError(
        `${PKG}: chaining 'deferred' needs the AuditStaged model (copy it from '${PKG}/schema.prisma', migrate, ` +
          `then install '${PKG}/sql/postgres/audit-staged.sql').`,
      )
    }
    return client.auditStaged
  }

  /** Stages one entry — through the caller's transaction when this store came from `inTransaction(tx)`. No RETURNING: the row is not read back. */
  async stage(entry: AuditStagedEntry): Promise<void> {
    const data: Record<string, unknown> = {
      id: entry.id,
      chain: auditChainKey(entry.tenantId),
      source: entry.source,
      event: entry.event,
      payload: entry.payload === undefined ? null : JSON.stringify(entry.payload),
      actorId: entry.actorId ?? null,
      tenantId: entry.tenantId ?? null,
      requestId: entry.requestId ?? null,
      at: at(entry.at),
      ip: entry.ip ?? null,
      userAgent: entry.userAgent ?? null,
      mac: entry.mac,
    }
    // Only entries with a subject write the columns, as in append(): a staging
    // table from before 2.4 keeps working until a subject is recorded.
    if (entry.subjectType !== undefined) data.subjectType = entry.subjectType
    if (entry.subjectId !== undefined) data.subjectId = entry.subjectId
    await this.staging().createMany({ data: [data] })
  }

  async stagedChains(): Promise<Array<string | undefined>> {
    const rows = (await this.staging().findMany({ distinct: ['chain'], select: { chain: true } })) as unknown as Array<{ chain: string }>
    return rows.map((r) => parseAuditChainKey(r.chain))
  }

  /**
   * One sealing batch, in one transaction: the chain's advisory lock WITHOUT
   * waiting (held elsewhere → -1), the oldest staged rows of the chain by
   * `pos` (no high-water mark), the head, `link`, then `audit_seal`, which
   * re-checks the batch against the head and the staged rows, copies them into
   * `audit_entries` and removes them from staging.
   */
  async sealChain(tenantId: string | undefined, limit: number, link: AuditSealLinker): Promise<number> {
    assertAuditLimit(limit)
    const client = this.client
    if (typeof client.$transaction !== 'function') throw new TypeError(`${PKG}: sealChain needs a Prisma client with $transaction`)
    const chain = auditChainKey(tenantId)
    return client.$transaction(
      async (tx: PrismaAuditClient) => {
        const [lock] = await tx.$queryRawUnsafe!(`SELECT pg_try_advisory_xact_lock(${LOCK_CLASS}, hashtext($1)) AS ok`, chain)
        if (lock?.ok !== true) return -1
        const rows = (await this.staging(tx).findMany({ where: { chain }, orderBy: { pos: 'asc' }, take: limit })).map(toStaged)
        if (rows.length === 0) return 0
        const head = await new PrismaAuditStore(tx, this.options).chainHead(tenantId)
        const links = link(rows, head)
        assertSealBatch(rows, links, head)
        const batch = JSON.stringify(links.map((l) => ({ id: l.id, seq: l.seq, prevHash: l.prevHash, hash: l.hash, nonce: l.nonce ?? null })))
        const [result] = await tx.$queryRawUnsafe!('SELECT audit_seal($1, $2::jsonb) AS n', chain, batch)
        if (Number(result?.n) !== rows.length) throw new Error(`${PKG}: audit_seal moved ${String(result?.n)} of ${rows.length} entries`)
        return rows.length
      },
      { maxWait: 5_000, timeout: 60_000 },
    )
  }

  async stagedStats(): Promise<AuditStagedStats> {
    const staging = this.staging()
    if (typeof staging.aggregate === 'function') {
      const a = await staging.aggregate({ _count: { _all: true }, _min: { stagedAt: true } })
      return { count: Number(a._count?._all ?? 0), oldestStagedAt: a._min?.stagedAt ? (a._min.stagedAt as Date).getTime() : undefined }
    }
    const rows = await staging.findMany({ orderBy: { stagedAt: 'asc' }, select: { stagedAt: true } })
    return { count: rows.length, oldestStagedAt: rows[0]?.stagedAt.getTime() }
  }

  async readStaged(range: { afterPos?: string | undefined; limit: number }): Promise<AuditStagedEntry[]> {
    assertAuditLimit(range.limit)
    if (range.afterPos !== undefined && !/^\d{1,19}$/.test(range.afterPos)) throw new TypeError('readStaged: afterPos must be a staging position')
    const rows = await this.staging().findMany({
      ...(range.afterPos !== undefined ? { where: { pos: { gt: BigInt(range.afterPos) } } } : {}),
      orderBy: { pos: 'asc' },
      take: range.limit,
    })
    return rows.map(toStaged)
  }

  /**
   * The owner's quarantine (store opened with the OWNER's credentials): under
   * the chain lock, keeps the staged row whole in `audit_staged_quarantine`
   * with the reason and the authorizer, removes it from staging (the guard
   * trigger lets only this session's marked delete through) and appends the
   * attestation. The application's role has no DELETE on staging: run as it,
   * this fails.
   */
  async quarantineStaged(
    entryId: string,
    record: { reasonRef: string; authorizedBy: string },
    make: (entry: AuditStagedEntry, head: AuditChainHead | undefined) => { attestation: AuditEntry; macValid: boolean },
  ): Promise<AuditQuarantineResult> {
    const client = this.client
    if (typeof client.$transaction !== 'function' || client.auditStagedQuarantine === undefined) {
      throw new TypeError(`${PKG}: quarantineStaged needs $transaction and the AuditStagedQuarantine model`)
    }
    if (typeof entryId !== 'string') throw new TypeError('quarantineStaged: entryId must be a string')
    return client.$transaction(async (tx: PrismaAuditClient) => {
      const staging = this.staging(tx)
      const [row] = await staging.findMany({ where: { id: entryId }, take: 1 })
      if (row === undefined) throw new AuditEntryNotFoundError()
      const entry = toStaged(row)
      await tx.$executeRawUnsafe!(`SELECT pg_advisory_xact_lock(${LOCK_CLASS}, hashtext($1))`, row.chain)
      const head = await new PrismaAuditStore(tx, this.options).chainHead(entry.tenantId)
      const { attestation, macValid } = make(entry, head)
      await tx.auditStagedQuarantine!.create({
        data: {
          pos: BigInt(String(row.pos)), id: row.id, chain: row.chain, source: row.source, event: row.event, payload: row.payload,
          actorId: row.actorId, tenantId: row.tenantId, requestId: row.requestId, at: row.at, ip: row.ip, userAgent: row.userAgent,
          ...(row.subjectType != null ? { subjectType: row.subjectType } : {}),
          ...(row.subjectId != null ? { subjectId: row.subjectId } : {}),
          mac: row.mac, stagedAt: row.stagedAt, macValid, reasonRef: record.reasonRef, authorizedBy: record.authorizedBy,
          attestationId: attestation.id,
        },
      })
      await tx.$executeRawUnsafe!(`SELECT set_config('basalt.audit_sealing', 'on', true)`)
      const removed = await staging.deleteMany!({ where: { id: entryId } })
      await tx.$executeRawUnsafe!(`SELECT set_config('basalt.audit_sealing', 'off', true)`)
      if (removed.count !== 1) throw new Error(`${PKG}: quarantine removed ${removed.count} staged rows`)
      await new PrismaAuditStore(tx, this.options).append(attestation)
      return { entry, macValid, attestation }
    })
  }

  /**
   * Fails unless `sql/postgres/audit-staged.sql` is installed: the sealing
   * function, the guard trigger, and CACHE 1 on the staging sequence (staging
   * order must follow real time). `auditPlugin` calls it at boot.
   */
  async assertReady(): Promise<void> {
    if (typeof this.client.$queryRawUnsafe !== 'function') throw new TypeError(`${PKG}: chaining 'deferred' needs $queryRawUnsafe`)
    const [r] = await this.client.$queryRawUnsafe(
      `SELECT to_regprocedure('audit_seal(text,jsonb)') IS NOT NULL AS seal,
              EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'audit_staged_guard' AND NOT tgisinternal) AS guard,
              (SELECT cache_size FROM pg_sequences WHERE schemaname = current_schema() AND sequencename = 'audit_staged_pos_seq') AS cache`,
    )
    const missing = [r?.seal !== true && 'the audit_seal function', r?.guard !== true && 'the audit_staged_guard trigger', Number(r?.cache) !== 1 && 'CACHE 1 on audit_staged_pos_seq'].filter(Boolean)
    if (missing.length > 0) {
      throw new Error(`${PKG}: chaining 'deferred' is not installed — missing ${missing.join(', ')}. Run '${PKG}/sql/postgres/audit-staged.sql' in a migration.`)
    }
  }

  async append(entry: AuditEntry): Promise<void> {
    const data = this.toData(entry)
    try {
      await this.client.auditEntry.create({ data })
    } catch (error) {
      if (entry.seq !== undefined && isChainConflict(error)) {
        throw new AuditChainConflictError(entry.tenantId, entry.seq, { cause: error })
      }
      throw error
    }
  }

  /** The row to insert for `entry`, length-checked. */
  private toData(entry: AuditEntry): Record<string, unknown> {
    // The 1.2 columns are only sent when set: an app that upgrades without
    // enabling integrity / request capture keeps working on its old schema.
    const data: Record<string, unknown> = {
      id: entry.id,
      source: entry.source,
      event: entry.event,
      payload: entry.payload === undefined ? null : JSON.stringify(entry.payload),
      actorId: entry.actorId ?? null,
      tenantId: entry.tenantId ?? null,
      requestId: entry.requestId ?? null,
      at: at(entry.at),
    }
    if (entry.seq !== undefined) {
      data.chain = auditChainKey(entry.tenantId)
      data.seq = entry.seq
      data.prevHash = entry.prevHash ?? null
      data.hash = entry.hash ?? null
    }
    if (entry.ip !== undefined) data.ip = entry.ip
    if (entry.userAgent !== undefined) data.userAgent = entry.userAgent
    // Only v3 entries (integrity.erasable) carry one: apps that do not opt in
    // need no `nonce` column.
    if (entry.nonce !== undefined) data.nonce = entry.nonce
    // Only entries with a subject write the columns: a schema from before 2.3
    // keeps working for everything else.
    if (entry.subjectType !== undefined) data.subjectType = entry.subjectType
    if (entry.subjectId !== undefined) data.subjectId = entry.subjectId
    // Before the insert: a truncated row would be written and then fail
    // verification forever; a refused one leaves the chain as it was.
    assertColumnLengths(PKG, this.limits, 'AuditEntry', data)
    return data
  }

  async get(id: string): Promise<AuditEntry | undefined> {
    // A non-string id (an object from a parsed query string) would be read by
    // Prisma as a filter operator.
    if (typeof id !== 'string') throw new TypeError('get: `id` must be a string')
    const delegate = this.client.auditEntry
    const row =
      typeof delegate.findUnique === 'function'
        ? await delegate.findUnique({ where: { id } })
        : (await delegate.findMany({ where: { id }, take: 1 }))[0]
    return row == null ? undefined : toEntry(row)
  }

  /**
   * The attested erasure, in one interactive transaction: an `updateMany`
   * conditioned on the row's `hash` and `redactedBy` still equalling `expect`
   * (count ≠ 1 → {@link AuditRedactionConflictError}), then the attestation's
   * insert under the `(chain, seq)` unique constraint (`AuditChainConflictError`).
   * Any error rolls both back. Needs the `redaction` / `redactedBy` columns of
   * the 2.1 schema.
   */
  async redact(write: AuditRedactionWrite): Promise<void> {
    const client = this.client
    if (typeof client.$transaction !== 'function' || typeof client.auditEntry.updateMany !== 'function') {
      throw new AuditRedactionRefusedError(
        'unsupported-store',
        `${PKG}: redact() needs a Prisma client with $transaction and auditEntry.updateMany ` +
          '(every generated PrismaClient has both — a hand-written client or an extension must expose them).',
      )
    }
    const { attestationId, ...erased } = write.redaction
    const update: Record<string, unknown> = {
      payload: write.payload === undefined ? null : JSON.stringify(write.payload),
      ip: write.ip ?? null,
      userAgent: write.userAgent ?? null,
      redaction: auditStableJson(erased),
      redactedBy: attestationId,
    }
    // A v3 row has a nonce to destroy (and therefore the column); clearing it on
    // other rows would make the 2.1 schema without `nonce` fail for nothing.
    if (parseAuditHash(write.expect.hash)?.version === 3) update.nonce = null
    assertColumnLengths(PKG, this.limits, 'AuditEntry', update)
    let linked = write.attestation
    await client.$transaction(async (tx: PrismaAuditClient) => {
      // The chain's lock, as the deferred sealer takes it: the attestation is
      // linked here, after the head read under it, which no sealer is moving.
      let locked = false
      if (this.advisoryLock.supported && typeof tx.$executeRawUnsafe === 'function') {
        try {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(${LOCK_CLASS}, hashtext($1))`, auditChainKey(write.attestation.tenantId))
          locked = true
        } catch (error) {
          if (!isMissingAdvisoryLock(error)) throw error
          this.advisoryLock.supported = false
        }
      }
      if (locked && write.link) linked = write.link(await new PrismaAuditStore(tx, this.options).chainHead(write.attestation.tenantId))
      const attestation = this.toData(linked)
      const { count } = await tx.auditEntry.updateMany!({
        where: { id: write.id, hash: write.expect.hash ?? null, redactedBy: write.expect.redactedBy ?? null },
        data: update,
      })
      if (count !== 1) throw new AuditRedactionConflictError(write.id)
      try {
        await tx.auditEntry.create({ data: attestation })
      } catch (error) {
        if (linked.seq !== undefined && isChainConflict(error)) {
          throw new AuditChainConflictError(linked.tenantId, linked.seq, { cause: error })
        }
        throw error
      }
    })
  }

  async chainHead(tenantId: string | undefined): Promise<AuditChainHead | undefined> {
    const [row] = await this.client.auditEntry.findMany({
      where: { chain: auditChainKey(tenantId), seq: { not: null } },
      orderBy: [{ seq: 'desc' }],
      take: 1,
    })
    return row?.seq != null && row.hash != null ? { seq: row.seq, hash: row.hash } : undefined
  }

  async readChain(tenantId: string | undefined, range: AuditChainRange): Promise<AuditEntry[]> {
    assertAuditLimit(range.limit)
    const seq: Record<string, number> = { gte: range.fromSeq }
    if (range.toSeq !== undefined) seq.lte = range.toSeq
    const rows = await this.client.auditEntry.findMany({
      where: { chain: auditChainKey(tenantId), seq },
      orderBy: [{ seq: 'asc' }],
      take: range.limit,
    })
    return rows.map(toEntry)
  }

  async countUnchained(tenantId: string | undefined): Promise<number> {
    const where = { seq: null, tenantId: tenantId ?? null }
    if (this.client.auditEntry.count) return this.client.auditEntry.count({ where })
    return (await this.client.auditEntry.findMany({ where, select: { id: true } })).length
  }

  /**
   * Rows of the tenant outside its chain: no `seq`, a `seq` below 1, or a
   * `chain` other than the tenant's (NULL or a forged name). Those claiming a
   * chain position are returned whatever their `at` — a legacy row has neither.
   * Spelled with `OR` rather than `NOT`: SQL `NOT (chain = x AND …)` is NULL,
   * not true, for a NULL `chain`, and would hide exactly the rows sought.
   */
  async readUnchained(tenantId: string | undefined, range: AuditUnchainedRange): Promise<AuditEntry[]> {
    assertAuditLimit(range.limit)
    if (typeof range.since !== 'number' || !Number.isFinite(range.since)) throw new TypeError('readUnchained: `since` must be a finite number')
    const rows = await this.client.auditEntry.findMany({
      where: {
        tenantId: tenantId ?? null,
        AND: [
          { OR: [{ chain: null }, { chain: { not: auditChainKey(tenantId) } }, { seq: null }, { seq: { lt: 1 } }] },
          { OR: [{ at: { gte: at(range.since) } }, { seq: { not: null } }, { chain: { not: null } }] },
        ],
      },
      orderBy: [{ at: 'asc' }, { id: 'asc' }],
      take: range.limit,
    })
    return rows.map(toEntry)
  }

  async chainTenants(): Promise<Array<string | undefined>> {
    const rows = await this.client.auditEntry.findMany({
      where: { chain: { not: null } },
      distinct: ['chain'],
      select: { chain: true },
    })
    return rows.map((r) => parseAuditChainKey(r.chain as string))
  }

  /**
   * Every tenant with at least one row, chained or not (`undefined` = rows
   * without a tenant) — a `SELECT DISTINCT "tenantId"` (served by the
   * `[tenantId, at]` index), so `verifyAll()` reaches chainless tenants without
   * reading the whole trail.
   */
  async auditTenants(): Promise<Array<string | undefined>> {
    const rows = await this.client.auditEntry.findMany({ distinct: ['tenantId'], select: { tenantId: true } })
    return rows.map((r) => r.tenantId ?? undefined)
  }

  async query(query: AuditQuery): Promise<AuditEntry[]> {
    // Validated here too, not only in Audit.trail(): the store is public API, and
    // a filter that is an object (`{ not: 'x' }` from `?tenantId[not]=x`) would be
    // read by Prisma as an operator, and a string `limit` would reach `take`.
    assertAuditQuery(query)
    // Exact filters — including an event name with no wildcard — push down to the
    // database, and so does the limit. Only a wildcard pattern still needs matching
    // in code, and then the rows are read in bounded pages: a `limit: 50` query must
    // never materialise the whole (unbounded) trail.
    const where: Record<string, unknown> = {}
    if (query.tenantId !== undefined) where.tenantId = query.tenantId
    if (query.actorId !== undefined) where.actorId = query.actorId
    if (query.subjectType !== undefined) where.subjectType = query.subjectType
    if (query.subjectId !== undefined) where.subjectId = query.subjectId
    if (query.since !== undefined || query.until !== undefined) {
      where.at = {
        ...(query.since !== undefined ? { gte: at(query.since) } : {}),
        ...(query.until !== undefined ? { lt: at(query.until) } : {}),
      }
    }
    if (query.before !== undefined) {
      // Keyset: strictly after the cursor in the (at desc, id desc) order.
      const cursorAt = at(query.before.at)
      where.OR = [{ at: { lt: cursorAt } }, { at: cursorAt, id: { lt: query.before.id } }]
    }
    const exact = exactEventMatch(query.event)
    if (exact !== undefined) where.event = exact
    if (query.chainedOnly === true) {
      // Prisma cannot compare two columns, so "the chain its own tenant maps
      // to" is checked in code below (on the paged path).
      where.seq = { gte: 1 }
      where.chain = { not: null }
    }
    const orderBy = [{ at: 'desc' }, { id: 'desc' }] // newest first, deterministic ties
    const needsPatternMatch = query.event !== undefined && exact === undefined
    const needsCodeFilter = needsPatternMatch || query.chainedOnly === true
    const keep = (row: PAuditEntry, entry: AuditEntry): boolean =>
      (!needsPatternMatch || patternMatches(query.event as string, entry.event)) &&
      (query.chainedOnly !== true || row.chain === auditChainKey(entry.tenantId))

    if (!needsCodeFilter) {
      const rows = await this.client.auditEntry.findMany({
        where,
        orderBy,
        ...(query.limit !== undefined ? { take: query.limit } : {}),
      })
      return rows.map(toEntry)
    }

    const out: AuditEntry[] = []
    for (let skip = 0; ; skip += AUDIT_SCAN_PAGE) {
      const rows = await this.client.auditEntry.findMany({ where, orderBy, take: AUDIT_SCAN_PAGE, skip })
      for (const row of rows) {
        const entry = toEntry(row)
        if (!keep(row, entry)) continue
        out.push(entry)
        if (query.limit !== undefined && out.length >= query.limit) return out
      }
      if (rows.length < AUDIT_SCAN_PAGE) return out
    }
  }
}

export interface PrismaAuditStores {
  store: PrismaAuditStore
}

/**
 * Wire the audit store to your Prisma client, named to drop straight into
 * `auditPlugin`:
 *
 * ```ts
 * const a = prismaAuditStore(prisma) // on MySQL: prismaAuditStore(prisma, { columnLimits: 'mysql' })
 * auditPlugin({ store: a.store })
 * ```
 */
// Fail fast with an actionable message when the Prisma client lacks the models
// this package needs (the alternative is a cryptic "reading 'create' of undefined").
function ensureModel(client: unknown, delegate: string, pkg: string): void {
  let value: unknown
  try {
    value = (client as Record<string, unknown>)[delegate]
  } catch {
    return // lazy/proxy client (e.g. database-per-tenant) — validated at first use
  }
  if (value == null) {
    throw new Error(
      `${pkg}: the Prisma client has no \`${delegate}\` model. Add its models to your ` +
        `schema.prisma (run \`basalt prisma:sync\`, or copy from '${pkg}/schema.prisma'), then \`prisma generate\`.`,
    )
  }
}

export function prismaAuditStore(client: PrismaAuditClient, options: PrismaAuditStoreOptions = {}): PrismaAuditStores {
  ensureModel(client, 'auditEntry', PKG)
  return { store: new PrismaAuditStore(client, options) }
}
