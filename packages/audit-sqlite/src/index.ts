// esbuild strips the `node:` prefix from a static `node:sqlite` import — it's a
// newer builtin it doesn't recognize — and emits a broken `from "sqlite"`. Load
// it through an opaque specifier so the bundler leaves it exactly as written.
const sqliteSpecifier = 'node:sqlite'
const { DatabaseSync } = (await import(sqliteSpecifier)) as typeof import('node:sqlite')
type DatabaseSync = InstanceType<typeof DatabaseSync>
import {
  AUDIT_SCAN_PAGE,
  AUDIT_SYSTEM_CHAIN,
  assertAuditLimit,
  assertAuditQuery,
  AuditChainConflictError,
  auditChainKey,
  AuditRedactionConflictError,
  type AuditRedactionMarker,
  type AuditRedactionWrite,
  auditStableJson,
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

/**
 * Durable, SQLite-backed implementation of the `@basaltkit/audit` `AuditStore`, on
 * Node's built-in `node:sqlite`. Append-only by contract. Zero external
 * dependencies. The single-node reference backend; the production
 * (Postgres/MySQL) counterpart is `@basaltkit/audit-prisma`. The one in-place
 * change is `redact()` — an attested erasure (see `Audit.redact`).
 *
 * Requires Node 22.5+ (stable and flag-free on Node 24; `--experimental-sqlite`
 * on 22.x).
 */

export function openAuditDatabase(location = ':memory:'): DatabaseSync {
  const db = new DatabaseSync(location)
  migrate(db)
  return db
}

export function migrate(db: DatabaseSync): void {
  db.exec('PRAGMA journal_mode = WAL')
  // Wait up to 5s for a competing writer's lock instead of throwing
  // 'database is locked' immediately — smooths over dev reloads / concurrency.
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_entries (
      id         TEXT PRIMARY KEY,
      source     TEXT NOT NULL,
      event      TEXT NOT NULL,
      payload    TEXT,
      actor_id   TEXT,
      tenant_id  TEXT,
      request_id TEXT,
      at         INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_audit_tenant ON audit_entries (tenant_id, at);
    CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_entries (at);
    CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_entries (actor_id, at);
  `)
  // Hash-chain and request columns, added to databases created before them.
  // (ADD COLUMN throws when the column already exists — ignore that.) Old rows
  // keep NULLs: `verify()` reports them as unchained (legacy), not as broken.
  // `redaction` / `redacted_by`: the marker of an attested erasure (Audit.redact);
  // `nonce`: the per-entry secret of a v3 hash (integrity.erasable).
  for (const column of [
    'chain TEXT',
    'seq INTEGER',
    'prev_hash TEXT',
    'hash TEXT',
    'ip TEXT',
    'user_agent TEXT',
    'redaction TEXT',
    'redacted_by TEXT',
    'nonce TEXT',
    'subject_type TEXT',
    'subject_id TEXT',
  ]) {
    try {
      db.exec(`ALTER TABLE audit_entries ADD COLUMN ${column}`)
    } catch {
      /* column already present */
    }
  }
  // One writer per (chain, seq): a second replica racing for the same seq gets a
  // constraint error (→ AuditChainConflictError → retry) instead of forking the
  // chain. `chain` is never NULL on chained rows — NULLs are distinct in a
  // unique index, which would leave the system chain unprotected.
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_audit_chain_seq ON audit_entries (chain, seq)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_audit_subject ON audit_entries (subject_type, subject_id, at)')
}

interface AuditRow {
  id: string
  source: string
  event: string
  payload: string | null
  actor_id: string | null
  tenant_id: string | null
  request_id: string | null
  at: number
  seq: number | null
  prev_hash: string | null
  hash: string | null
  ip: string | null
  user_agent: string | null
  redaction: string | null
  redacted_by: string | null
  nonce: string | null
  subject_type: string | null
  subject_id: string | null
}

/**
 * The redaction marker of a row, or `undefined` when it has none. A half-set
 * or unparsable marker is returned malformed rather than dropped, so
 * `verify()` fails closed (`redaction-mismatch`) instead of silently reading
 * the row as unredacted.
 */
function toMarker(r: AuditRow): AuditRedactionMarker | undefined {
  if (r.redaction === null && r.redacted_by === null) return undefined
  let erased: unknown
  try {
    erased = r.redaction === null ? undefined : (JSON.parse(r.redaction) as unknown)
  } catch {
    erased = undefined
  }
  return { ...(erased !== null && typeof erased === 'object' ? erased : {}), attestationId: r.redacted_by } as AuditRedactionMarker
}

const toEntry = (r: AuditRow): AuditEntry => {
  const redaction = toMarker(r)
  return {
    id: r.id,
    source: r.source as AuditEntry['source'],
    event: r.event,
    payload: r.payload === null ? undefined : (JSON.parse(r.payload) as unknown),
    actorId: r.actor_id ?? undefined,
    tenantId: r.tenant_id ?? undefined,
    requestId: r.request_id ?? undefined,
    at: r.at,
    ...(r.ip !== null ? { ip: r.ip } : {}),
    ...(r.user_agent !== null ? { userAgent: r.user_agent } : {}),
    ...(r.seq !== null ? { seq: r.seq } : {}),
    ...(r.prev_hash !== null ? { prevHash: r.prev_hash } : {}),
    ...(r.hash !== null ? { hash: r.hash } : {}),
    ...(r.nonce !== null ? { nonce: r.nonce } : {}),
    ...(r.subject_type != null ? { subjectType: r.subject_type } : {}),
    ...(r.subject_id != null ? { subjectId: r.subject_id } : {}),
    ...(redaction !== undefined ? { redaction } : {}),
  }
}

/** The `(chain, seq)` unique index fired — as opposed to any other constraint. */
const isChainConflict = (error: unknown): boolean =>
  error instanceof Error && /UNIQUE constraint failed: audit_entries\.chain, audit_entries\.seq/.test(error.message)

type Bindable = null | number | string

export class SqliteAuditStore implements AuditStore {
  constructor(private readonly db: DatabaseSync) {}

  /**
   * This store over the connection that holds the caller's transaction (BK-U21).
   * SQLite transactions belong to the connection: pass the `DatabaseSync` the
   * caller ran `BEGIN` on (usually the same one this store was built with).
   */
  inTransaction(tx: unknown): SqliteAuditStore {
    if (tx === this.db) return this
    if (tx === null || typeof tx !== 'object' || typeof (tx as { prepare?: unknown }).prepare !== 'function') {
      throw new TypeError('@basaltkit/audit-sqlite: inTransaction needs the DatabaseSync connection that holds the transaction')
    }
    return new SqliteAuditStore(tx as DatabaseSync)
  }

  async append(entry: AuditEntry): Promise<void> {
    this.insert(entry)
  }

  async get(id: string): Promise<AuditEntry | undefined> {
    if (typeof id !== 'string') throw new TypeError('get: `id` must be a string')
    const row = this.db.prepare('SELECT * FROM audit_entries WHERE id = ?').get(id) as unknown as AuditRow | undefined
    return row === undefined ? undefined : toEntry(row)
  }

  /**
   * The attested erasure, in one `BEGIN IMMEDIATE` transaction: the row is
   * updated only while its `hash` and `redacted_by` still equal `expect`
   * (else {@link AuditRedactionConflictError}), and the attestation is inserted
   * under the `(chain, seq)` unique index (else `AuditChainConflictError`).
   * Any error rolls both back.
   */
  async redact(write: AuditRedactionWrite): Promise<void> {
    const { attestationId, ...erased } = write.redaction
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = this.db
        .prepare(
          `UPDATE audit_entries
              SET payload = ?, ip = ?, user_agent = ?, nonce = NULL, redaction = ?, redacted_by = ?
            WHERE id = ? AND hash IS ? AND redacted_by IS ?`,
        )
        .run(
          write.payload === undefined ? null : JSON.stringify(write.payload),
          write.ip ?? null,
          write.userAgent ?? null,
          auditStableJson(erased),
          attestationId,
          write.id,
          write.expect.hash ?? null,
          write.expect.redactedBy ?? null,
        )
      if (Number(result.changes) !== 1) throw new AuditRedactionConflictError(write.id)
      this.insert(write.attestation)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private insert(entry: AuditEntry): void {
    try {
      this.db
        .prepare(
          `INSERT INTO audit_entries
             (id, source, event, payload, actor_id, tenant_id, request_id, at, chain, seq, prev_hash, hash, ip, user_agent, nonce, subject_type, subject_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          entry.id,
          entry.source,
          entry.event,
          entry.payload === undefined ? null : JSON.stringify(entry.payload),
          entry.actorId ?? null,
          entry.tenantId ?? null,
          entry.requestId ?? null,
          entry.at,
          entry.seq === undefined ? null : auditChainKey(entry.tenantId),
          entry.seq ?? null,
          entry.prevHash ?? null,
          entry.hash ?? null,
          entry.ip ?? null,
          entry.userAgent ?? null,
          entry.nonce ?? null,
          entry.subjectType ?? null,
          entry.subjectId ?? null,
        )
    } catch (error) {
      if (isChainConflict(error)) throw new AuditChainConflictError(entry.tenantId, entry.seq, { cause: error })
      throw error
    }
  }

  async chainHead(tenantId: string | undefined): Promise<AuditChainHead | undefined> {
    const row = this.db
      .prepare('SELECT seq, hash FROM audit_entries WHERE chain = ? AND seq IS NOT NULL ORDER BY seq DESC LIMIT 1')
      .get(auditChainKey(tenantId)) as { seq: number; hash: string } | undefined
    return row ? { seq: row.seq, hash: row.hash } : undefined
  }

  async readChain(tenantId: string | undefined, range: AuditChainRange): Promise<AuditEntry[]> {
    assertAuditLimit(range.limit)
    const args: Bindable[] = [auditChainKey(tenantId), range.fromSeq]
    let sql = 'SELECT * FROM audit_entries WHERE chain = ? AND seq >= ?'
    if (range.toSeq !== undefined) {
      sql += ' AND seq <= ?'
      args.push(range.toSeq)
    }
    sql += ' ORDER BY seq ASC, rowid ASC LIMIT ?'
    return (this.db.prepare(sql).all(...args, range.limit) as unknown as AuditRow[]).map(toEntry)
  }

  async countUnchained(tenantId: string | undefined): Promise<number> {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM audit_entries WHERE seq IS NULL AND tenant_id IS ?')
      .get(tenantId ?? null) as { n: number }
    return Number(row.n)
  }

  /**
   * Rows of the tenant outside its chain: no `seq`, a `seq` below 1, or a
   * `chain` other than the tenant's (NULL or a forged name). Those claiming a
   * chain position are returned whatever their `at` — a legacy row has neither.
   */
  async readUnchained(tenantId: string | undefined, range: AuditUnchainedRange): Promise<AuditEntry[]> {
    assertAuditLimit(range.limit)
    if (typeof range.since !== 'number' || !Number.isFinite(range.since)) throw new TypeError('readUnchained: `since` must be a finite number')
    const rows = this.db
      .prepare(
        `SELECT * FROM audit_entries
          WHERE tenant_id IS ?
            AND NOT (chain IS NOT NULL AND chain = ? AND seq IS NOT NULL AND seq >= 1)
            AND (at >= ? OR seq IS NOT NULL OR chain IS NOT NULL)
          ORDER BY at ASC, rowid ASC LIMIT ?`,
      )
      .all(tenantId ?? null, auditChainKey(tenantId), range.since, range.limit) as unknown as AuditRow[]
    return rows.map(toEntry)
  }

  async chainTenants(): Promise<Array<string | undefined>> {
    const rows = this.db.prepare('SELECT DISTINCT chain FROM audit_entries WHERE chain IS NOT NULL').all() as unknown as Array<{
      chain: string
    }>
    return rows.map((r) => parseAuditChainKey(r.chain))
  }

  /**
   * Every tenant with at least one row, chained or not (`undefined` = rows
   * without a tenant) — one `SELECT DISTINCT` over the tenant index, so
   * `verifyAll()` reaches chainless tenants without reading the whole trail.
   */
  async auditTenants(): Promise<Array<string | undefined>> {
    const rows = this.db.prepare('SELECT DISTINCT tenant_id FROM audit_entries').all() as unknown as Array<{
      tenant_id: string | null
    }>
    return rows.map((r) => r.tenant_id ?? undefined)
  }

  async query(query: AuditQuery): Promise<AuditEntry[]> {
    // Validated here too, not only in Audit.trail(): the store is public API.
    assertAuditQuery(query)
    // Exact filters — including an event name with no wildcard — push down to SQL,
    // and so does the limit. Only a wildcard pattern still needs matching in code,
    // and then rows are read in bounded LIMIT/OFFSET pages: a `limit: 50` query must
    // never SELECT the whole (unbounded) trail into memory.
    const where: string[] = []
    const args: Bindable[] = []
    if (query.tenantId !== undefined) {
      where.push('tenant_id = ?')
      args.push(query.tenantId)
    }
    if (query.actorId !== undefined) {
      where.push('actor_id = ?')
      args.push(query.actorId)
    }
    if (query.since !== undefined) {
      where.push('at >= ?')
      args.push(query.since)
    }
    if (query.until !== undefined) {
      where.push('at < ?')
      args.push(query.until)
    }
    if (query.subjectType !== undefined) {
      where.push('subject_type = ?')
      args.push(query.subjectType)
    }
    if (query.subjectId !== undefined) {
      where.push('subject_id = ?')
      args.push(query.subjectId)
    }
    if (query.before !== undefined) {
      // Keyset: strictly after the cursor in the (at desc, id desc) order.
      where.push('(at < ? OR (at = ? AND id < ?))')
      args.push(query.before.at, query.before.at, query.before.id)
    }
    const exact = exactEventMatch(query.event)
    if (exact !== undefined) {
      where.push('event = ?')
      args.push(exact)
    }
    if (query.chainedOnly === true) {
      // In the chain its own tenant maps to — a row with a NULL or forged
      // `chain` is left out even when it carries a `seq`.
      where.push("seq IS NOT NULL AND seq >= 1 AND chain = (CASE WHEN tenant_id IS NULL THEN ? ELSE 't:' || tenant_id END)")
      args.push(AUDIT_SYSTEM_CHAIN)
    }
    const base =
      'SELECT * FROM audit_entries' +
      (where.length ? ` WHERE ${where.join(' AND ')}` : '') +
      // Newest first; ties by id, which `Audit` writes as a time-ordered
      // UUIDv7 — the write order, and the order a `before` cursor pages in.
      ' ORDER BY at DESC, id DESC'

    const read = (limit: number | undefined, offset: number): AuditEntry[] => {
      // LIMIT/OFFSET are bound parameters, never interpolated into the SQL text.
      if (limit === undefined) return (this.db.prepare(base).all(...args) as unknown as AuditRow[]).map(toEntry)
      return (this.db.prepare(`${base} LIMIT ? OFFSET ?`).all(...args, limit, offset) as unknown as AuditRow[]).map(toEntry)
    }

    if (query.event === undefined || exact !== undefined) return read(query.limit, 0)

    const pattern = query.event
    const out: AuditEntry[] = []
    for (let offset = 0; ; offset += AUDIT_SCAN_PAGE) {
      const page = read(AUDIT_SCAN_PAGE, offset)
      for (const entry of page) {
        if (!patternMatches(pattern, entry.event)) continue
        out.push(entry)
        if (query.limit !== undefined && out.length >= query.limit) return out
      }
      if (page.length < AUDIT_SCAN_PAGE) return out
    }
  }
}

export interface SqliteAuditStores {
  db: DatabaseSync
  store: SqliteAuditStore
}

/**
 * Open a database (or reuse a `DatabaseSync`) and return the audit store wired to
 * it, named to drop straight into `auditPlugin`:
 *
 * ```ts
 * const a = sqliteAuditStore('./data/audit.db')
 * auditPlugin({ store: a.store })
 * ```
 */
export function sqliteAuditStore(dbOrLocation: DatabaseSync | string = ':memory:'): SqliteAuditStores {
  const db = typeof dbOrLocation === 'string' ? openAuditDatabase(dbOrLocation) : dbOrLocation
  if (typeof dbOrLocation !== 'string') migrate(db)
  return { db, store: new SqliteAuditStore(db) }
}
