import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { parseDuration, type DurationInput } from '@basaltkit/core'

/** What a {@link OneTimeCodeStore} keeps per subject: never the code, only its keyed hash. */
export interface OneTimeCodeRecord {
  hash: string
  expiresAt: number
  attempts: number
}

/**
 * Where outstanding codes live. `attempt` must be atomic across replicas
 * (an `UPDATE … SET attempts = attempts + 1 RETURNING attempts`, a Redis
 * `HINCRBY`): it is what caps guessing.
 */
export interface OneTimeCodeStore {
  /** Replaces any outstanding code for the subject. */
  set(subject: string, record: OneTimeCodeRecord): Promise<void>
  get(subject: string): Promise<OneTimeCodeRecord | undefined>
  /** Counts one verification attempt; resolves the new count (0 when there is no code). */
  attempt(subject: string): Promise<number>
  /** Removes the code; resolves whether one was there — the single-use guard (`DELETE … ` row count). */
  delete(subject: string): Promise<boolean>
}

/** In-process {@link OneTimeCodeStore} — one replica, or tests. */
export class MemoryOneTimeCodeStore implements OneTimeCodeStore {
  private readonly records = new Map<string, OneTimeCodeRecord>()
  async set(subject: string, record: OneTimeCodeRecord): Promise<void> {
    this.records.set(subject, { ...record })
  }
  async get(subject: string): Promise<OneTimeCodeRecord | undefined> {
    const record = this.records.get(subject)
    return record ? { ...record } : undefined
  }
  async attempt(subject: string): Promise<number> {
    const record = this.records.get(subject)
    if (!record) return 0
    record.attempts += 1
    return record.attempts
  }
  async delete(subject: string): Promise<boolean> {
    return this.records.delete(subject)
  }
}

export interface OneTimeCodesOptions {
  /** Default: in-process. A shared store needs a shared `secret`. */
  store?: OneTimeCodeStore
  /** HMAC key for the stored hashes (>= 32 chars). Required with a `store`; random per process otherwise. */
  secret?: string
  /** Lifetime of a code. Default `'10m'`. */
  ttl?: DurationInput
  /** Digits. Default 6 (4..10). */
  length?: number
  /** Wrong guesses before the code is burnt. Default 5. */
  maxAttempts?: number
  now?: () => number
}

/**
 * Numeric one-time codes for someone who is not (or not yet) a user — a
 * signer confirming by SMS or email, a guest proving an address. Only a keyed
 * hash is stored; a code is single-use, expires, and is burnt after
 * `maxAttempts` wrong guesses. Delivery is yours (mailer, `smsChannel`).
 *
 * ```ts
 * const codes = new OneTimeCodes({ store, secret: env.OTP_SECRET })
 * const code = await codes.issue(`sign:${signer.id}`)   // send it
 * await codes.verify(`sign:${signer.id}`, input)        // true once
 * ```
 */
export class OneTimeCodes {
  private readonly store: OneTimeCodeStore
  private readonly secret: string
  private readonly ttlMs: number
  private readonly length: number
  private readonly maxAttempts: number
  private readonly now: () => number

  constructor(options: OneTimeCodesOptions = {}) {
    if (options.store && options.secret === undefined) {
      throw new TypeError('OneTimeCodes: a shared `store` needs a shared `secret` (>= 32 chars)')
    }
    if (options.secret !== undefined && (typeof options.secret !== 'string' || options.secret.length < 32)) {
      throw new TypeError('OneTimeCodes: `secret` must be at least 32 characters')
    }
    const length = options.length ?? 6
    if (!Number.isInteger(length) || length < 4 || length > 10) throw new TypeError('OneTimeCodes: `length` must be 4..10')
    this.store = options.store ?? new MemoryOneTimeCodeStore()
    this.secret = options.secret ?? randomBytes(32).toString('hex')
    this.ttlMs = parseDuration(options.ttl ?? '10m')
    this.length = length
    this.maxAttempts = options.maxAttempts ?? 5
    this.now = options.now ?? Date.now
  }

  private hash(subject: string, code: string): string {
    return createHmac('sha256', this.secret).update(`${subject}\u0000${code}`).digest('hex')
  }

  /** A fresh code for `subject`, replacing any outstanding one. Send it; it is not kept. */
  async issue(subject: string, options: { ttl?: DurationInput } = {}): Promise<string> {
    if (typeof subject !== 'string' || subject === '') throw new TypeError('OneTimeCodes: `subject` is required')
    const code = String(randomInt(0, 10 ** this.length)).padStart(this.length, '0')
    const ttl = options.ttl !== undefined ? parseDuration(options.ttl) : this.ttlMs
    await this.store.set(subject, { hash: this.hash(subject, code), expiresAt: this.now() + ttl, attempts: 0 })
    return code
  }

  /** `true` exactly once for the right code, before it expires and within `maxAttempts`. */
  async verify(subject: string, code: string): Promise<boolean> {
    if (typeof subject !== 'string' || typeof code !== 'string') return false
    const record = await this.store.get(subject)
    if (!record) return false
    if (record.expiresAt <= this.now()) {
      await this.store.delete(subject)
      return false
    }
    // Count the attempt before comparing, so parallel guesses cannot exceed the budget.
    const attempts = await this.store.attempt(subject)
    if (attempts === 0 || attempts > this.maxAttempts) {
      await this.store.delete(subject)
      return false
    }
    const given = Buffer.from(this.hash(subject, code.trim()))
    const expected = Buffer.from(record.hash)
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      if (attempts >= this.maxAttempts) await this.store.delete(subject)
      return false
    }
    // Two right answers racing: only the one that removes the code wins.
    return this.store.delete(subject)
  }
}
