import { createHash, randomBytes, randomUUID } from 'node:crypto'

/** SHA-256 of a session id — only this is persisted, never the raw cookie value. */
const hashSessionId = (id: string): string => createHash('sha256').update(id).digest('hex')

/** The stored user record. Apps map this onto their own user table. */
export interface AuthUser {
  id: string
  email: string
  passwordHash: string
  emailVerified?: boolean
  [key: string]: unknown
}

/** What lands in ctx().user — never carries the password hash. */
export interface PublicUser {
  id: string
  email: string
  emailVerified?: boolean
}

/** Fields the email-verification / password-reset flows update on a user. */
export type UserPatch = Partial<Pick<AuthUser, 'passwordHash' | 'emailVerified'>>

/** What {@link UserSource.create} receives. */
export interface NewUser {
  email: string
  passwordHash: string
  /** Create the account already verified. Default `false`. */
  emailVerified?: boolean
}

export interface UserSource {
  findByEmail(email: string): Promise<AuthUser | null>
  findById(id: string): Promise<AuthUser | null>
  /**
   * Creates an account. `emailVerified` is set only by trusted server-side
   * flows (`Auth.register(…, { emailVerified: true })`, a provider-verified
   * social login) and must be persisted with the row; omitted means `false`.
   * The public register route never passes it.
   */
  create(data: NewUser): Promise<AuthUser>
  /** Required for email verification and password reset. Returns the updated user. */
  update?(id: string, patch: UserPatch): Promise<AuthUser | null>
  /**
   * Bulk counterpart of {@link UserSource.findById}, for resolving the contact
   * details of accounts the caller already knows — e.g. "email every admin of
   * this tenant" (`@basaltkit/teams`' `roleRecipients`). Without it a caller
   * either makes one round trip per id or reads the auth tables directly; the
   * point of this method is that it has to do neither.
   *
   * Contract:
   *  - resolves {@link PublicUser}, **never** `AuthUser` — a directory lookup
   *    has no business carrying a password hash, and a driver should not even
   *    SELECT the credential columns;
   *  - one entry per **found** id, in the order of `ids`; ids with no account
   *    are omitted, so the result may be shorter than the input;
   *  - duplicate ids yield a single entry, and an empty list resolves to `[]`
   *    without touching the database.
   *
   * Optional: stores written before it keep compiling, and callers fall back to
   * one `findById` per id.
   */
  findByIds?(ids: readonly string[]): Promise<PublicUser[]>
}

/**
 * Projects a stored user onto the safe, non-credential shape. Local to this
 * module: the exported `publicUser` lives in `auth.ts`, which imports from
 * here, so stores can't reach for it without a cycle.
 */
const contactOf = (user: AuthUser): PublicUser => ({
  id: user.id,
  email: user.email,
  emailVerified: user.emailVerified ?? false,
})

export class MemoryUserSource implements UserSource {
  private readonly users = new Map<string, AuthUser>()

  async findByEmail(email: string): Promise<AuthUser | null> {
    // Emails are case-insensitive identities (Auth canonicalises them; this also
    // matches rows written before that, in whatever case they were stored).
    const wanted = email.trim().toLowerCase()
    for (const user of this.users.values()) {
      if (user.email.toLowerCase() === wanted) return user
    }
    return null
  }

  async findById(id: string): Promise<AuthUser | null> {
    return this.users.get(id) ?? null
  }

  async findByIds(ids: readonly string[]): Promise<PublicUser[]> {
    const out: PublicUser[] = []
    const seen = new Set<string>()
    for (const id of ids) {
      if (seen.has(id)) continue
      seen.add(id)
      const user = this.users.get(id)
      // Project, never hand out the live record: this is a contact list.
      if (user) out.push(contactOf(user))
    }
    return out
  }

  async create(data: NewUser): Promise<AuthUser> {
    const user: AuthUser = {
      id: randomUUID(),
      email: data.email,
      passwordHash: data.passwordHash,
      emailVerified: data.emailVerified === true,
    }
    this.users.set(user.id, user)
    return user
  }

  async update(id: string, patch: UserPatch): Promise<AuthUser | null> {
    const user = this.users.get(id)
    if (!user) return null
    Object.assign(user, patch)
    return user
  }
}

// --- federated identities (OAuth / OIDC account links) ----------------------

/**
 * A federated identity bound to a local account: the provider's stable subject
 * (`sub`), not the email it happens to assert today. Once linked, the provider
 * account keeps reaching the same local account even if its email changes at
 * the IdP, and another subject asserting the same email does not.
 */
export interface AccountLink {
  /** Provider name as configured (`'google'`, `'acme-okta'`, …). */
  provider: string
  /** The provider's stable subject identifier (OIDC `sub`, GitHub user id). */
  subject: string
  userId: string
  /** The (canonical) email the provider asserted when the link was made — informational. */
  email: string
  createdAt: number
}

export interface AccountLinkStore {
  /** The link for `(provider, subject)`, or null. */
  find(provider: string, subject: string): Promise<AccountLink | null>
  /**
   * Inserts the link. MUST be atomic on `(provider, subject)`: when a link for
   * that pair already exists (for any user) nothing is written and `false` is
   * returned — two concurrent first logins cannot both bind the subject.
   */
  create(link: AccountLink): Promise<boolean>
  /** Every link of a user (any provider). */
  forUser(userId: string): Promise<AccountLink[]>
  remove(provider: string, subject: string): Promise<void>
  /** Drops every link of a user — fired when an unverified account is adopted. */
  deleteAllForUser(userId: string): Promise<void>
}

/** NUL cannot occur in either part, so the key is unambiguous. */
const linkKey = (provider: string, subject: string): string => `${provider}\0${subject}`

export class MemoryAccountLinkStore implements AccountLinkStore {
  private readonly links = new Map<string, AccountLink>()

  async find(provider: string, subject: string): Promise<AccountLink | null> {
    const found = this.links.get(linkKey(provider, subject))
    return found ? { ...found } : null
  }
  // Synchronous check-and-insert: no await between the read and the write.
  async create(link: AccountLink): Promise<boolean> {
    const key = linkKey(link.provider, link.subject)
    if (this.links.has(key)) return false
    this.links.set(key, { ...link })
    return true
  }
  async forUser(userId: string): Promise<AccountLink[]> {
    return [...this.links.values()].filter((l) => l.userId === userId).map((l) => ({ ...l }))
  }
  async remove(provider: string, subject: string): Promise<void> {
    this.links.delete(linkKey(provider, subject))
  }
  async deleteAllForUser(userId: string): Promise<void> {
    for (const [key, link] of this.links) if (link.userId === userId) this.links.delete(key)
  }
}

// --- one-time tokens (email verification, password reset) ------------------

export type AuthTokenPurpose = 'verify_email' | 'reset_password' | 'mfa_challenge' | 'login_handoff'

export interface AuthTokenRecord {
  token: string
  userId: string
  purpose: AuthTokenPurpose
  expiresAt: number
  usedAt?: number
}

/** Stores single-use, expiring tokens for verification and reset flows. */
export interface AuthTokenStore {
  create(record: AuthTokenRecord): Promise<void>
  find(token: string): Promise<AuthTokenRecord | null>
  /**
   * Consumes the token. MUST be a compare-and-swap: mark it used only if it is
   * still unused, and return whether THIS call did the consuming — `false` means
   * a concurrent caller got there first. Returning `void` keeps the pre-CAS
   * behaviour (the caller then trusts its earlier read), so third-party stores
   * written against the old contract keep working, without the race protection.
   */
  markUsed(token: string): Promise<boolean | void>
  /** Invalidate outstanding tokens of a purpose for a user before issuing a new one. */
  deleteForUser(userId: string, purpose: AuthTokenPurpose): Promise<void>
}

export class MemoryAuthTokenStore implements AuthTokenStore {
  private readonly records = new Map<string, AuthTokenRecord>()

  async create(record: AuthTokenRecord): Promise<void> {
    this.records.set(record.token, record)
  }
  async find(token: string): Promise<AuthTokenRecord | null> {
    return this.records.get(token) ?? null
  }
  async markUsed(token: string): Promise<boolean> {
    const record = this.records.get(token)
    if (!record || record.usedAt !== undefined) return false
    record.usedAt = Date.now()
    return true
  }
  async deleteForUser(userId: string, purpose: AuthTokenPurpose): Promise<void> {
    for (const [token, record] of this.records) {
      if (record.userId === userId && record.purpose === purpose) this.records.delete(token)
    }
  }
}

// --- API keys ---------------------------------------------------------------

/**
 * A stored API key. The plaintext key is never persisted — only its SHA-256
 * `hash` (for O(1) lookup) and a short `prefix` (for display in listings).
 */
export interface ApiKeyRecord {
  id: string
  /** Human label, e.g. "CI pipeline". */
  name: string
  /** Visible portion shown in listings, e.g. `mk_live_ab12cd`. */
  prefix: string
  /** SHA-256 of the full presented key. */
  hash: string
  /** Owning tenant, when created inside a tenant context. */
  tenantId?: string
  /** User who created the key, when created by a logged-in user. */
  userId?: string
  /** Granted scopes; `*` means all. */
  scopes: string[]
  createdAt: number
  /** Unix timestamp in milliseconds; omitted means the key never expires. */
  expiresAt?: number
  lastUsedAt?: number
  revokedAt?: number
  /**
   * The non-human actor this key acts as (opaque and app-defined, e.g.
   * `erp-sync`). Mutually exclusive with `userId`; immutable once issued.
   */
  serviceId?: string
  /**
   * SHA-256 of the secret the last rotation replaced. It keeps verifying until
   * `previousHashExpiresAt`. Never exposed in {@link ApiKeyInfo}.
   */
  previousHash?: string
  /** When the pre-rotation secret stops verifying (ms). Absent: it already does not. */
  previousHashExpiresAt?: number
  /** Time of the last rotation (ms). */
  rotatedAt?: number
  /**
   * Client addresses allowed to use the key: canonical IPv4/IPv6 addresses or
   * CIDR networks. Absent or empty means any address.
   */
  allowedIps?: string[]
  /** Flat app metadata (who requested the key, a ticket, a label). Never used for authorization. */
  meta?: Record<string, string>
}

/** What a listing exposes — never a hash, current or previous. */
export type ApiKeyInfo = Omit<ApiKeyRecord, 'hash' | 'previousHash'>

/**
 * Narrows a listing. A store may use it to filter early, but `ApiKeys.list`
 * re-applies every field itself: a store that ignores one never widens a result.
 */
export interface ApiKeyFilter {
  tenantId?: string
  userId?: string
  serviceId?: string
}

/**
 * The mutable fields of a key, as `ApiKeyStore.update` receives them. `null`
 * clears a field. Identity (`id`, `tenantId`, `userId`, `serviceId`,
 * `createdAt`) is not part of it, and drivers ignore it at runtime too: moving
 * a key to another owner would be a privilege transfer.
 */
export interface ApiKeyPatch {
  name?: string
  scopes?: string[]
  expiresAt?: number | null
  hash?: string
  prefix?: string
  previousHash?: string | null
  previousHashExpiresAt?: number | null
  rotatedAt?: number
  allowedIps?: string[] | null
  meta?: Record<string, string> | null
}

/** Options of {@link ApiKeyStore.update}. */
export interface ApiKeyUpdateOptions {
  /** Compare-and-set: apply only while the record's current `hash` still equals this value. */
  ifHash?: string
}

export interface ApiKeyStore {
  create(record: ApiKeyRecord): Promise<void>
  /**
   * The record whose `hash` equals `hash`. A store that implements
   * {@link update} MUST also return the record whose `previousHash` equals it
   * (rotation grace); `ApiKeys` re-checks the grace window itself.
   */
  findByHash(hash: string): Promise<ApiKeyRecord | null>
  findById(id: string): Promise<ApiKeyRecord | null>
  /** Active (non-revoked) keys matching the filter. */
  list(filter: ApiKeyFilter): Promise<ApiKeyRecord[]>
  touch(id: string, at: number): Promise<void>
  revoke(id: string, at: number): Promise<void>
  /**
   * Applies `patch` atomically to a NON-revoked record — with `ifHash`, only
   * while its current hash still equals it. Returns the updated record, or
   * `null` when nothing matched (unknown, revoked, or the precondition failed).
   *
   * Optional, so stores written before it keep compiling; without it
   * `ApiKeys.update`/`setExpiry`/`rotate` throw 501
   * `AUTH_APIKEY_STORE_UNSUPPORTED`. Implementing it commits the store to the
   * `previousHash` lookup in {@link findByHash}.
   */
  update?(id: string, patch: ApiKeyPatch, options?: ApiKeyUpdateOptions): Promise<ApiKeyRecord | null>
}

/** The fields an {@link ApiKeyPatch} may change — drivers apply nothing else. */
export const API_KEY_PATCH_FIELDS = [
  'name',
  'scopes',
  'expiresAt',
  'hash',
  'prefix',
  'previousHash',
  'previousHashExpiresAt',
  'rotatedAt',
  'allowedIps',
  'meta',
] as const satisfies readonly (keyof ApiKeyPatch)[]

/** A detached copy, as a database returns: callers never alias the stored row. */
const copyApiKey = (record: ApiKeyRecord): ApiKeyRecord => ({
  ...record,
  scopes: [...record.scopes],
  ...(record.allowedIps !== undefined ? { allowedIps: [...record.allowedIps] } : {}),
  ...(record.meta !== undefined ? { meta: { ...record.meta } } : {}),
})

export class MemoryApiKeyStore implements ApiKeyStore {
  private readonly records = new Map<string, ApiKeyRecord>()

  async create(record: ApiKeyRecord): Promise<void> {
    this.records.set(record.id, copyApiKey(record))
  }

  async findByHash(hash: string): Promise<ApiKeyRecord | null> {
    for (const record of this.records.values()) {
      if (record.hash === hash || record.previousHash === hash) return copyApiKey(record)
    }
    return null
  }

  async findById(id: string): Promise<ApiKeyRecord | null> {
    const record = this.records.get(id)
    return record ? copyApiKey(record) : null
  }

  async list(filter: ApiKeyFilter): Promise<ApiKeyRecord[]> {
    const out: ApiKeyRecord[] = []
    for (const record of this.records.values()) {
      if (record.revokedAt !== undefined) continue
      if (filter.tenantId !== undefined && record.tenantId !== filter.tenantId) continue
      if (filter.userId !== undefined && record.userId !== filter.userId) continue
      if (filter.serviceId !== undefined && record.serviceId !== filter.serviceId) continue
      out.push(copyApiKey(record))
    }
    return out
  }

  async update(id: string, patch: ApiKeyPatch, options: ApiKeyUpdateOptions = {}): Promise<ApiKeyRecord | null> {
    const record = this.records.get(id)
    if (!record || record.revokedAt !== undefined) return null
    if (options.ifHash !== undefined && record.hash !== options.ifHash) return null
    const target = record as unknown as Record<string, unknown>
    for (const field of API_KEY_PATCH_FIELDS) {
      if (!Object.hasOwn(patch, field)) continue
      const value = patch[field]
      if (value === undefined) continue
      if (value === null) delete target[field]
      else target[field] = Array.isArray(value) ? [...value] : typeof value === 'object' ? { ...value } : value
    }
    return copyApiKey(record)
  }

  async touch(id: string, at: number): Promise<void> {
    const record = this.records.get(id)
    if (record) record.lastUsedAt = at
  }

  async revoke(id: string, at: number): Promise<void> {
    const record = this.records.get(id)
    if (record) record.revokedAt = at
  }
}

// --- MFA (TOTP) -------------------------------------------------------------

/**
 * Per-user MFA state. `secret` is the base32 TOTP secret; `recoveryCodes`
 * holds SHA-256 hashes of single-use backup codes (never the plaintext).
 */
export interface MfaRecord {
  secret: string
  enabled: boolean
  recoveryCodes: string[]
  /**
   * The last TOTP step (counter) accepted for this user. Codes at a step ≤ this
   * are rejected, so an intercepted 6-digit code cannot be replayed within its
   * validity window (RFC 6238 §5.2). Undefined until the first accepted code.
   */
  lastUsedStep?: number
}

export interface MfaStore {
  get(userId: string): Promise<MfaRecord | null>
  set(userId: string, record: MfaRecord): Promise<void>
  delete(userId: string): Promise<void>
  /**
   * Atomically records `step` as the last accepted TOTP step, only if MFA is
   * enabled and no step ≥ `step` was accepted before (a conditional UPDATE).
   * Returns whether THIS call consumed it. Optional: without it, Auth falls back
   * to get → set, which lets two parallel requests replay the same code.
   */
  consumeTotpStep?(userId: string, step: number): Promise<boolean>
  /**
   * Atomically removes the recovery-code hash, returning whether THIS call
   * removed it (a compare-and-swap). Optional, with the same fallback caveat.
   */
  consumeRecoveryCode?(userId: string, hash: string): Promise<boolean>
}

export class MemoryMfaStore implements MfaStore {
  private readonly records = new Map<string, MfaRecord>()

  async get(userId: string): Promise<MfaRecord | null> {
    return this.records.get(userId) ?? null
  }
  async set(userId: string, record: MfaRecord): Promise<void> {
    this.records.set(userId, record)
  }
  async delete(userId: string): Promise<void> {
    this.records.delete(userId)
  }
  // Synchronous check-and-set: no await between the read and the write.
  async consumeTotpStep(userId: string, step: number): Promise<boolean> {
    const record = this.records.get(userId)
    if (!record || !record.enabled) return false
    if (record.lastUsedStep !== undefined && step <= record.lastUsedStep) return false
    record.lastUsedStep = step
    return true
  }
  async consumeRecoveryCode(userId: string, hash: string): Promise<boolean> {
    const record = this.records.get(userId)
    if (!record || !record.enabled) return false
    const index = record.recoveryCodes.indexOf(hash)
    if (index === -1) return false
    record.recoveryCodes.splice(index, 1)
    return true
  }
}

/**
 * Per-user access-token version. Access tokens carry the version they were
 * minted at; bumping it (on password reset or an explicit "log out everywhere")
 * invalidates every access token issued before the bump — the missing piece for
 * revoking stateless JWTs before they expire. Opt-in via `authPlugin`.
 */
export interface TokenVersionStore {
  /** Current version for the user (0 if never bumped). */
  get(userId: string): Promise<number>
  /** Bump the version and return the new value. */
  increment(userId: string): Promise<number>
}

export class MemoryTokenVersionStore implements TokenVersionStore {
  private readonly versions = new Map<string, number>()

  async get(userId: string): Promise<number> {
    return this.versions.get(userId) ?? 0
  }
  async increment(userId: string): Promise<number> {
    const next = (this.versions.get(userId) ?? 0) + 1
    this.versions.set(userId, next)
    return next
  }
}

export interface SessionRecord {
  id: string
  userId: string
  expiresAt: number
  /**
   * Last time the session was used (ms), for the idle timeout
   * (`AuthOptions.sessionIdleTtl`). Stores that implement `touch` set it at
   * creation and return it from `find`; absent on rows written before.
   */
  lastSeenAt?: number
}

export interface SessionStore {
  create(userId: string, ttlMs: number): Promise<SessionRecord>
  /** Returns null for unknown or expired sessions. */
  find(id: string): Promise<SessionRecord | null>
  delete(id: string): Promise<boolean>
  /**
   * Deletes every session for a user — fired on password reset so a reset logs
   * out all of the user's active sessions, not just token-based clients.
   * Optional so existing stores keep compiling; implement it to close the gap.
   */
  deleteAllForUser?(userId: string): Promise<void>
  /**
   * Records activity on a session (`lastSeenAt = at`); `id` is the raw id, as
   * for `find`. Required by `AuthOptions.sessionIdleTtl`, optional otherwise.
   * Auth throttles the calls, so a store sees at most a few per idle window.
   */
  touch?(id: string, at: number): Promise<void>
}

export class MemorySessionStore implements SessionStore {
  private readonly sessions = new Map<string, SessionRecord>()

  async create(userId: string, ttlMs: number): Promise<SessionRecord> {
    // Mint a raw id for the client (cookie), but key/store by its hash so a leak
    // of the session table can't be replayed as a live session.
    const rawId = randomBytes(32).toString('base64url')
    const hashed = hashSessionId(rawId)
    const now = Date.now()
    const expiresAt = now + ttlMs
    this.sessions.set(hashed, { id: hashed, userId, expiresAt, lastSeenAt: now })
    return { id: rawId, userId, expiresAt, lastSeenAt: now }
  }

  async find(id: string): Promise<SessionRecord | null> {
    const hashed = hashSessionId(id)
    const record = this.sessions.get(hashed)
    if (!record) return null
    if (Date.now() >= record.expiresAt) {
      this.sessions.delete(hashed)
      return null
    }
    // Echo the id the caller queried with (never the stored hash).
    return {
      id,
      userId: record.userId,
      expiresAt: record.expiresAt,
      ...(record.lastSeenAt !== undefined ? { lastSeenAt: record.lastSeenAt } : {}),
    }
  }

  async delete(id: string): Promise<boolean> {
    return this.sessions.delete(hashSessionId(id))
  }

  async touch(id: string, at: number): Promise<void> {
    const record = this.sessions.get(hashSessionId(id))
    if (record) record.lastSeenAt = at
  }

  async deleteAllForUser(userId: string): Promise<void> {
    for (const [key, record] of this.sessions) {
      if (record.userId === userId) this.sessions.delete(key)
    }
  }
}

export interface RefreshRecord {
  token: string
  familyId: string
  userId: string
  expiresAt: number
  usedAt?: number
}

export interface RefreshTokenStore {
  create(record: RefreshRecord): Promise<void>
  find(token: string): Promise<RefreshRecord | null>
  /**
   * Consumes the refresh token. MUST be a compare-and-swap: mark it used only if
   * it is still unused, and return whether THIS call did the consuming. Reuse
   * detection depends on it — a plain `UPDATE … WHERE token = ?` lets two
   * concurrent refreshes of a stolen+legitimate token both succeed. Returning
   * `void` keeps the pre-CAS behaviour for stores written against the old contract.
   */
  markUsed(token: string): Promise<boolean | void>
  /** Revokes every token of a family — fired on reuse detection. */
  revokeFamily(familyId: string): Promise<void>
  /** Revokes every token of a user — fired on password reset. Optional. */
  revokeAllForUser?(userId: string): Promise<void>
}

export class MemoryRefreshTokenStore implements RefreshTokenStore {
  private readonly records = new Map<string, RefreshRecord>()

  async create(record: RefreshRecord): Promise<void> {
    this.records.set(record.token, record)
  }

  async find(token: string): Promise<RefreshRecord | null> {
    return this.records.get(token) ?? null
  }

  async markUsed(token: string): Promise<boolean> {
    const record = this.records.get(token)
    if (!record || record.usedAt !== undefined) return false
    record.usedAt = Date.now()
    return true
  }

  async revokeFamily(familyId: string): Promise<void> {
    for (const [token, record] of this.records) {
      if (record.familyId === familyId) this.records.delete(token)
    }
  }

  async revokeAllForUser(userId: string): Promise<void> {
    for (const [token, record] of this.records) {
      if (record.userId === userId) this.records.delete(token)
    }
  }
}
