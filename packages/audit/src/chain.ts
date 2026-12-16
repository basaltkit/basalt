import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { BasaltError } from '@basaltkit/core'
import type { AuditEntry } from './index.js'

/**
 * Hash-chain primitives for a verifiable audit trail.
 *
 * Every chained entry carries `seq` (its position in the chain, from 1),
 * `prevHash` (the previous entry's `hash`, or {@link AUDIT_CHAIN_GENESIS} for the
 * first) and `hash`. Chains are per tenant, plus one for entries recorded without
 * a tenant (the system chain).
 *
 * Two hash formats coexist in one chain:
 *
 * - **v2** (every entry written since key ids were introduced) — self-describing:
 *   `v2:sha256:<hex>` or `v2:hmac-sha256:<keyId>:<hex>`. The digest covers
 *   `prevHash + "\n" + canonicalAuditEntry(entry, { alg, keyId })`, so the
 *   algorithm and the key id are part of what is authenticated. A verifier picks
 *   the key by id, which is what lets a key be rotated without invalidating the
 *   entries the previous key signed. See {@link computeAuditHashV2}.
 * - **v1** (legacy) — a bare 64-hex SHA-256 / HMAC-SHA256 over
 *   `prevHash + "\n" + canonicalAuditEntry(entry)`, naming neither. Still
 *   verified: under every key the verifier holds. See {@link computeAuditHash}.
 * - **v3** (opt-in, `integrity.erasable`) — v2 plus a per-entry random `nonce`
 *   in the canonical form: `v3:sha256:<hex>` / `v3:hmac-sha256:<keyId>:<hex>`.
 *   Erasing the entry destroys the nonce, so its stored hash can no longer be
 *   used to confirm a guess of the erased value. See {@link computeAuditHashV3}.
 */

/** `prevHash` of the first entry of every chain. */
export const AUDIT_CHAIN_GENESIS = '0'.repeat(64)

/** Chain key of entries recorded without a tenant. */
export const AUDIT_SYSTEM_CHAIN = '@system'

/**
 * The durable chain identifier a store indexes `(chain, seq)` on. Never NULL —
 * SQL unique indexes treat NULLs as distinct, so the system chain needs a real
 * key to be protected against forks. The `t:` prefix keeps any tenant id from
 * colliding with {@link AUDIT_SYSTEM_CHAIN}.
 */
export function auditChainKey(tenantId: string | undefined): string {
  return tenantId === undefined ? AUDIT_SYSTEM_CHAIN : `t:${tenantId}`
}

/** Inverse of {@link auditChainKey}. */
export function parseAuditChainKey(key: string): string | undefined {
  return key === AUDIT_SYSTEM_CHAIN ? undefined : key.startsWith('t:') ? key.slice(2) : key
}

/**
 * Thrown by a store's `append` when `(chain, seq)` is already taken — another
 * writer (another replica, or another `Audit` instance) extended the chain
 * first. `Audit` re-reads the head and retries; stores must raise this (and not
 * silently accept a duplicate), otherwise concurrent writers fork the chain.
 */
export class AuditChainConflictError extends BasaltError {
  /** A concurrent writer won: retry (the store's own writes do; a caller's transaction is retried by the caller). */
  readonly status = 409
  constructor(tenantId: string | undefined, seq: number | undefined, options?: ErrorOptions) {
    super(
      'AUDIT_CHAIN_CONFLICT',
      `Audit chain ${auditChainKey(tenantId)} already has an entry at seq ${String(seq)} (concurrent writer).`,
      options,
    )
  }
}

/** Serializes JSON-like data with object keys sorted at every level. */
function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(record[k])}`).join(',')}}`
}

/**
 * The payload exactly as a durable store persists it: through a JSON round-trip
 * (so `undefined` members vanish, dates become strings, …). Hashing this form —
 * not the in-memory object — is what makes the hash reproducible after a read.
 */
function persistedPayload(payload: unknown): unknown {
  if (payload === undefined) return null
  const json = JSON.stringify(payload)
  return json === undefined ? null : (JSON.parse(json) as unknown)
}

/** How a v2 entry's digest was produced. */
export type AuditHashAlgorithm = 'sha256' | 'hmac-sha256'

/**
 * The grammar of a key id: 1–64 characters of `A-Z a-z 0-9 . _ -`. It is
 * written into every v2 hash (`v2:hmac-sha256:<keyId>:<hex>`), so `:` and
 * whitespace are out, and it is kept short enough for a MySQL `VARCHAR(191)`.
 */
export const AUDIT_KEY_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/

/**
 * Canonical, stable serialization of every field the hash covers. Explicit
 * field list (never "whatever keys the object has"), sorted keys, `null` for an
 * absent optional, and a format version so the scheme can evolve.
 *
 * Without `scheme` this is the v1 form. With it, the v2 form: the same fields
 * plus `alg` and `kid`, so the digest authenticates which algorithm and which
 * key produced it — relabelling an entry's key id breaks its hash. With
 * `scheme.version: 3`, the v3 form: v2 plus the entry's `nonce`.
 */
export function canonicalAuditEntry(
  entry: AuditEntry,
  scheme?: { alg: AuditHashAlgorithm; keyId?: string | undefined; version?: 2 | 3 },
): string {
  const fields = {
    id: entry.id,
    seq: entry.seq ?? null,
    tenantId: entry.tenantId ?? null,
    at: entry.at,
    source: entry.source,
    event: entry.event,
    actorId: entry.actorId ?? null,
    requestId: entry.requestId ?? null,
    ip: entry.ip ?? null,
    userAgent: entry.userAgent ?? null,
    payload: persistedPayload(entry.payload),
    // Only when present: an entry without a subject hashes exactly as it did
    // before subjects existed, so every older chain still verifies.
    ...(entry.subjectType !== undefined || entry.subjectId !== undefined
      ? { subjectType: entry.subjectType ?? null, subjectId: entry.subjectId ?? null }
      : {}),
  }
  if (scheme === undefined) return stableJson({ v: 1, ...fields })
  const v2 = { alg: scheme.alg, kid: scheme.keyId ?? null, ...fields }
  return stableJson(scheme.version === 3 ? { v: 3, ...v2, nonce: entry.nonce ?? null } : { v: 2, ...v2 })
}

/** An integrity key: a secret of at least 128 bits. */
export type AuditIntegrityKey = string | Uint8Array

/** A key together with the id recorded in the entries it signs. */
export interface AuditSigningKey {
  id: string
  key: AuditIntegrityKey
}

export function assertIntegrityKey(key: AuditIntegrityKey): void {
  if (typeof key !== 'string' && !(key instanceof Uint8Array)) {
    throw new TypeError('Audit integrity key must be a string or a Uint8Array')
  }
  const bytes = typeof key === 'string' ? Buffer.byteLength(key) : key.byteLength
  if (bytes < 16) throw new TypeError('Audit integrity key must be at least 16 bytes (128 bits)')
}

/** Throws unless `id` matches {@link AUDIT_KEY_ID_PATTERN}. */
export function assertAuditKeyId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !AUDIT_KEY_ID_PATTERN.test(id)) {
    throw new TypeError('Audit integrity key id must be 1-64 characters of A-Z, a-z, 0-9, ".", "_" or "-"')
  }
}

/**
 * The default id of a key: `k-` + the first 64 bits of
 * HMAC-SHA256(key, "basalt:audit:key-id"). Deterministic, so every replica
 * configured with the same key records the same id without being told one,
 * and one-way, so the id reveals nothing usable about the key.
 */
export function auditKeyId(key: AuditIntegrityKey): string {
  assertIntegrityKey(key)
  return `k-${createHmac('sha256', key).update('basalt:audit:key-id').digest('hex').slice(0, 16)}`
}

/**
 * The legacy (v1) hash of `entry` given its `prevHash` (genesis when absent):
 * a bare 64-hex SHA-256, or HMAC-SHA256 when a `key` is given. It names neither
 * algorithm nor key. `Audit` no longer writes it — see {@link computeAuditHashV2}
 * — but still verifies entries that carry it.
 */
export function computeAuditHash(entry: AuditEntry, key?: AuditIntegrityKey): string {
  const material = `${entry.prevHash ?? AUDIT_CHAIN_GENESIS}\n${canonicalAuditEntry(entry)}`
  return (key === undefined ? createHash('sha256') : createHmac('sha256', key)).update(material).digest('hex')
}

/**
 * The v2 hash of `entry` given its `prevHash` (genesis when absent) — what
 * `Audit` writes. Without `signer`: `v2:sha256:<hex>`. With one:
 * `v2:hmac-sha256:<signer.id>:<hex>`, the HMAC under `signer.key` (then a
 * database writer without the key cannot recompute a self-consistent chain).
 * The algorithm and key id are both in the string and in the digested
 * canonical form, so a verifier holding several keys knows which one to use,
 * and nobody can relabel an entry to another key.
 */
export function computeAuditHashV2(entry: AuditEntry, signer?: AuditSigningKey): string {
  if (signer !== undefined) assertAuditKeyId(signer.id)
  const alg: AuditHashAlgorithm = signer === undefined ? 'sha256' : 'hmac-sha256'
  const material = `${entry.prevHash ?? AUDIT_CHAIN_GENESIS}\n${canonicalAuditEntry(entry, { alg, keyId: signer?.id })}`
  const digest = (signer === undefined ? createHash('sha256') : createHmac('sha256', signer.key)).update(material).digest('hex')
  return signer === undefined ? `v2:sha256:${digest}` : `v2:hmac-sha256:${signer.id}:${digest}`
}

/**
 * The v3 hash of `entry` — {@link computeAuditHashV2} over the v3 canonical
 * form, which adds the entry's `nonce`: `v3:sha256:<hex>` or
 * `v3:hmac-sha256:<signer.id>:<hex>`. What `Audit` writes with
 * `integrity.erasable`. Once an erasure clears the nonce, nobody can recompute
 * the hash — so it no longer confirms a guess of an erased value.
 */
export function computeAuditHashV3(entry: AuditEntry, signer?: AuditSigningKey): string {
  if (signer !== undefined) assertAuditKeyId(signer.id)
  const alg: AuditHashAlgorithm = signer === undefined ? 'sha256' : 'hmac-sha256'
  const material = `${entry.prevHash ?? AUDIT_CHAIN_GENESIS}\n${canonicalAuditEntry(entry, { alg, keyId: signer?.id, version: 3 })}`
  const digest = (signer === undefined ? createHash('sha256') : createHmac('sha256', signer.key)).update(material).digest('hex')
  return signer === undefined ? `v3:sha256:${digest}` : `v3:hmac-sha256:${signer.id}:${digest}`
}

/** A stored `hash`, split into its parts. */
export type ParsedAuditHash =
  | { version: 1; digest: string }
  | { version: 2 | 3; alg: 'sha256'; digest: string }
  | { version: 2 | 3; alg: 'hmac-sha256'; keyId: string; digest: string }

/** Parses a stored `hash`; `undefined` for anything that is none of the formats. */
export function parseAuditHash(hash: unknown): ParsedAuditHash | undefined {
  if (typeof hash !== 'string') return undefined
  if (/^[0-9a-f]{64}$/.test(hash)) return { version: 1, digest: hash }
  const plain = /^v([23]):sha256:([0-9a-f]{64})$/.exec(hash)
  if (plain) return { version: plain[1] === '3' ? 3 : 2, alg: 'sha256', digest: plain[2]! }
  const keyed = /^v([23]):hmac-sha256:([A-Za-z0-9._-]{1,64}):([0-9a-f]{64})$/.exec(hash)
  if (keyed) return { version: keyed[1] === '3' ? 3 : 2, alg: 'hmac-sha256', keyId: keyed[2]!, digest: keyed[3]! }
  return undefined
}

/** Whether `value` is a well-formed stored hash (v1, v2 or v3). */
export function isAuditHash(value: unknown): value is string {
  return parseAuditHash(value) !== undefined
}

/** Constant-time comparison of two hash strings (a mismatch in length is simply false). */
function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/**
 * Checks an entry's stored `hash` against the keys a verifier holds, keyed by
 * id (empty = an unkeyed chain):
 *
 * - v2 / v3 `hmac-sha256` — recomputed under the key its id names;
 *   `'unknown-key'` when the verifier does not hold that id.
 * - v2 / v3 `sha256` — accepted only by an unkeyed verifier. A keyed verifier
 *   refuses it as `'hash-mismatch'`: anyone can compute a plain SHA-256, so
 *   accepting one would let a writer without the key extend or rewrite the chain.
 * - v1 — an unkeyed verifier recomputes the SHA-256; a keyed one accepts the
 *   HMAC under ANY key it holds (v1 never recorded which).
 */
export function checkAuditHash(
  entry: AuditEntry,
  keys: ReadonlyMap<string, AuditIntegrityKey>,
): 'ok' | 'hash-mismatch' | 'unknown-key' {
  const parsed = parseAuditHash(entry.hash)
  if (parsed === undefined) return 'hash-mismatch'
  const stored = entry.hash as string
  if (parsed.version === 1) {
    if (keys.size === 0) return sameHash(computeAuditHash(entry), stored) ? 'ok' : 'hash-mismatch'
    for (const key of keys.values()) if (sameHash(computeAuditHash(entry, key), stored)) return 'ok'
    return 'hash-mismatch'
  }
  const compute = parsed.version === 3 ? computeAuditHashV3 : computeAuditHashV2
  if (parsed.alg === 'sha256') {
    return keys.size === 0 && sameHash(compute(entry), stored) ? 'ok' : 'hash-mismatch'
  }
  const key = keys.get(parsed.keyId)
  if (key === undefined) return 'unknown-key'
  return sameHash(compute(entry, { id: parsed.keyId, key }), stored) ? 'ok' : 'hash-mismatch'
}

// ── Erasure (RFC 0005) ────────────────────────────────────────────────────────

/** The value an erased payload field (or a whole payload erased with `'all'`) holds. */
export const AUDIT_ERASED = '[erased]'

/**
 * Event of the attestation `Audit.redact()` appends: it binds the redacted
 * entry's id, `seq` and original `hash`, the erased fields and the digest of
 * the entry's new state. Reserved — `record()` refuses it, and the whole
 * `audit:` prefix is reserved for framework events.
 */
export const AUDIT_REDACTED_EVENT = 'audit:redacted'

/**
 * Digest of a redacted entry's state (`sha256:<hex>`): every header field, the
 * payload as persisted, and the erased set of its redaction marker (its
 * `attestationId` excluded). The `audit:redacted` attestation records it, and
 * `verify()` recomputes it — so editing anything on a redacted row, header
 * fields included, is detected although its original `hash` no longer covers
 * the content.
 */
export function auditRedactionState(entry: AuditEntry): string {
  const marker = entry.redaction
  const state = {
    r: 1,
    id: entry.id,
    seq: entry.seq ?? null,
    tenantId: entry.tenantId ?? null,
    at: entry.at,
    source: entry.source,
    event: entry.event,
    actorId: entry.actorId ?? null,
    requestId: entry.requestId ?? null,
    ip: entry.ip ?? null,
    userAgent: entry.userAgent ?? null,
    payload: persistedPayload(entry.payload),
    erased: marker === undefined ? null : { payload: marker.payload, ip: marker.ip, userAgent: marker.userAgent },
  }
  return `sha256:${createHash('sha256').update(stableJson(state)).digest('hex')}`
}

/**
 * Stable JSON (object keys sorted at every level). Stores use it to persist
 * the redaction marker, so the same marker always serializes the same way.
 */
export function auditStableJson(value: unknown): string {
  return stableJson(value)
}

/**
 * Thrown by a store's `redact()` when the entry no longer has the `hash` /
 * `redactedBy` the redaction was computed from — a concurrent redaction (on
 * another replica) got there first. Nothing was written; `Audit` re-reads the
 * entry and merges into the newer state.
 */
export class AuditRedactionConflictError extends BasaltError {
  constructor(entryId: string, options?: ErrorOptions) {
    super('AUDIT_REDACTION_CONFLICT', `Audit entry ${entryId} was changed by a concurrent redaction.`, options)
  }
}

/**
 * The entry to redact does not exist — or belongs to another tenant than the
 * scope of the call (the same error, so the API is no existence oracle).
 */
export class AuditEntryNotFoundError extends BasaltError {
  readonly status = 404
  constructor() {
    super('AUDIT_ENTRY_NOT_FOUND', 'Audit entry not found.')
  }
}

/** Why `Audit.redact()` refused — see {@link AuditRedactionRefusedError}. */
export type AuditRedactionRefusal = 'unverified' | 'residual' | 'unsupported-store'

/**
 * `Audit.redact()` refused to erase, and wrote nothing:
 *
 * - `'unverified'` — the entry does not verify as it is now (tampered, signed
 *   under a key this `Audit` does not hold, an attestation itself, or a chained
 *   entry on an `Audit` without integrity). Redacting it would bless tampered
 *   content with a fresh attestation.
 * - `'residual'` — after erasure the entry's hash would still confirm a guess
 *   of the erased value to more people than `request.residual` accepts.
 * - `'unsupported-store'` — the store cannot redact (no `get` / `redact`).
 */
export class AuditRedactionRefusedError extends BasaltError {
  readonly reason: AuditRedactionRefusal
  constructor(reason: AuditRedactionRefusal, message: string) {
    super('AUDIT_REDACTION_REFUSED', message, { details: { reason } })
    this.reason = reason
  }
}

// ─── Deferred chaining: staged entries (RFC 0006) ────────────────────────────

/**
 * The content seal of a staged entry: an HMAC (or a plain SHA-256 without a
 * key) over the canonical draft — every field the chain hash will cover except
 * `seq`, `prevHash` and `nonce`, which only the sealer knows. Written with the
 * entry inside the caller's transaction and checked by the sealer before the
 * entry joins the chain, so an entry altered while it waited is refused
 * instead of being sealed into a chain that would then verify.
 *
 * Format: `s1:hmac-sha256:<keyId>:<hex>` or `s1:sha256:<hex>`.
 */
export function computeAuditStagedMac(entry: AuditEntry, signer?: AuditSigningKey): string {
  if (signer !== undefined) assertAuditKeyId(signer.id)
  const alg: AuditHashAlgorithm = signer === undefined ? 'sha256' : 'hmac-sha256'
  const material = `audit-staged\n${canonicalAuditEntry({ ...entry, seq: undefined }, { alg, keyId: signer?.id, version: 2 })}`
  const digest = (signer === undefined ? createHash('sha256') : createHmac('sha256', signer.key)).update(material).digest('hex')
  return signer === undefined ? `s1:sha256:${digest}` : `s1:hmac-sha256:${signer.id}:${digest}`
}

/** A parsed staged-entry seal, or `undefined` when the value is not one. */
export function parseAuditStagedMac(mac: unknown): { alg: AuditHashAlgorithm; keyId?: string; digest: string } | undefined {
  if (typeof mac !== 'string') return undefined
  const keyed = /^s1:hmac-sha256:([A-Za-z0-9._-]{1,64}):([0-9a-f]{64})$/.exec(mac)
  if (keyed) return { alg: 'hmac-sha256', keyId: keyed[1]!, digest: keyed[2]! }
  const plain = /^s1:sha256:([0-9a-f]{64})$/.exec(mac)
  return plain ? { alg: 'sha256', digest: plain[1]! } : undefined
}

/**
 * Whether `entry` still matches the seal it was staged with. `keys` maps key
 * ids to keys (the signer's and the retired `verifyKeys`); a keyed seal under
 * an id absent from it, or a plain seal while the chain is keyed, fails.
 */
export function checkAuditStagedMac(
  entry: AuditEntry & { mac: string },
  keys: ReadonlyMap<string, AuditIntegrityKey>,
): boolean {
  const parsed = parseAuditStagedMac(entry.mac)
  if (parsed === undefined) return false
  if (parsed.alg === 'sha256') {
    if (keys.size > 0) return false
    return timingSafeHexEqual(computeAuditStagedMac(entry), entry.mac)
  }
  const key = keys.get(parsed.keyId!)
  if (key === undefined) return false
  return timingSafeHexEqual(computeAuditStagedMac(entry, { id: parsed.keyId!, key }), entry.mac)
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/** A staged entry whose content no longer matches its seal: the sealer stops (fail-closed). */
export class AuditStagedTamperError extends BasaltError {
  readonly entryId: string
  constructor(entryId: string) {
    super(
      'AUDIT_STAGED_TAMPERED',
      `Staged audit entry ${entryId} does not match its seal: it was altered while waiting to be chained. ` +
        'The sealer stopped; quarantine the entry (audit:staged:quarantine) after investigating.',
      { details: { entryId } },
    )
    this.entryId = entryId
  }
}

/**
 * `audit.record()` was called without `{ tx }` while a transaction is open in
 * the current async context (or with a `tx` that is not that transaction): the
 * entry would not commit or roll back with the change it describes.
 */
export class AuditOutsideTransactionError extends BasaltError {
  constructor(reason: 'missing-tx' | 'foreign-tx', event: string) {
    super(
      'AUDIT_OUTSIDE_TRANSACTION',
      reason === 'missing-tx'
        ? `audit.record("${event}") was called inside a transaction without { tx }: pass the transaction so the entry commits with the change.`
        : `audit.record("${event}") was given a tx that is not the transaction open in this context.`,
      { details: { reason, event } },
    )
  }
}

/**
 * The attestation {@link Audit.quarantineStaged} appends when a staged entry is
 * removed without being chained: the chain itself records that an entry was
 * set aside, which one, its content digest, why and on whose authority.
 */
export const AUDIT_STAGED_QUARANTINED_EVENT = 'audit:staged-quarantined'
