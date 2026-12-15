import type { SignatureRequest, SignatureStatus } from './types.js'

export interface SignatureListQuery {
  tenantId?: string
  reference?: { type: string; id: string }
  status?: SignatureStatus
}

/**
 * Where signature requests are kept. `save` replaces the whole request; it
 * must be atomic per request when `expect` is given (compare `status` and the
 * signers' statuses — the version a concurrent writer could have changed), and
 * return `false` instead of writing when it no longer matches.
 */
export interface SignatureStore {
  insert(request: SignatureRequest): Promise<void>
  get(id: string): Promise<SignatureRequest | null>
  /** The request one of whose signers holds this token hash (link driver). */
  findByTokenHash(tokenHash: string): Promise<SignatureRequest | null>
  /** The request a provider knows by this envelope id (provider webhooks). */
  findByProviderRef(driver: string, providerRef: string): Promise<SignatureRequest | null>
  /** Replaces the request if it still matches `expect` (optimistic concurrency). */
  save(request: SignatureRequest, expect: SignatureRequest): Promise<boolean>
  list(query: SignatureListQuery): Promise<SignatureRequest[]>
  /** Open requests whose `expiresAt` is at or before `now`. */
  dueForExpiry(now: number, limit: number): Promise<SignatureRequest[]>
}

/** The fields a concurrent change would move: compared by `save`. */
export const signatureVersion = (r: SignatureRequest): string => JSON.stringify([r.status, r.signers.map((s) => s.status)])

const clone = <T>(value: T): T => structuredClone(value)

/** In-process store (dev/tests). Copies on the way in and out. */
export class MemorySignatureStore implements SignatureStore {
  private readonly requests = new Map<string, SignatureRequest>()

  async insert(request: SignatureRequest): Promise<void> {
    if (this.requests.has(request.id)) throw new Error(`Signature request ${request.id} already exists`)
    this.requests.set(request.id, clone(request))
  }

  async get(id: string): Promise<SignatureRequest | null> {
    const request = this.requests.get(id)
    return request ? clone(request) : null
  }

  async findByTokenHash(tokenHash: string): Promise<SignatureRequest | null> {
    for (const request of this.requests.values()) {
      if (request.signers.some((s) => s.tokenHash === tokenHash)) return clone(request)
    }
    return null
  }

  async findByProviderRef(driver: string, providerRef: string): Promise<SignatureRequest | null> {
    for (const request of this.requests.values()) {
      if (request.driver === driver && request.providerRef === providerRef) return clone(request)
    }
    return null
  }

  async save(request: SignatureRequest, expect: SignatureRequest): Promise<boolean> {
    const current = this.requests.get(request.id)
    if (!current || signatureVersion(current) !== signatureVersion(expect)) return false
    this.requests.set(request.id, clone(request))
    return true
  }

  async list(query: SignatureListQuery): Promise<SignatureRequest[]> {
    return [...this.requests.values()]
      .filter(
        (r) =>
          (query.tenantId === undefined || r.tenantId === query.tenantId) &&
          (query.status === undefined || r.status === query.status) &&
          (query.reference === undefined || (r.reference?.type === query.reference.type && r.reference.id === query.reference.id)),
      )
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(clone)
  }

  async dueForExpiry(now: number, limit: number): Promise<SignatureRequest[]> {
    return [...this.requests.values()]
      .filter((r) => r.status === 'sent' && r.expiresAt <= now)
      .slice(0, limit)
      .map(clone)
  }
}
