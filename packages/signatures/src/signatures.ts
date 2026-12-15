import { createHash, randomUUID } from 'node:crypto'
import { createToken, definePlugin, type DurationInput, type HookBus, parseDuration, tryCtx } from '@basaltkit/core'
import { MemorySignatureStore, type SignatureListQuery, type SignatureStore } from './store.js'
import {
  SignatureClosedError,
  SignatureDocumentChangedError,
  SignatureInputError,
  SignatureNotFoundError,
  SignatureOutOfOrderError,
  type SignatureRequest,
  type Signer,
  type SignerEvidence,
} from './types.js'

declare module '@basaltkit/core' {
  interface BasaltHooks {
    /** Sent for signature. The signing links are NOT here (they are secrets): `request()` returns them. */
    'signature:requested': { request: SignatureRequest }
    /** One signer signed; the request may still wait for others. */
    'signature:signed': { request: SignatureRequest; signer: Signer }
    /** Every signer signed: fetch the signed document and store it (e.g. as a new file version). */
    'signature:completed': { request: SignatureRequest }
    /** A signer declined: the request is closed. */
    'signature:declined': { request: SignatureRequest; signer: Signer }
    'signature:expired': { request: SignatureRequest }
    'signature:cancelled': { request: SignatureRequest }
  }
}

/** The file being signed. */
export interface SignatureDocument {
  bytes: Uint8Array
  name: string
  contentType: string
}

/** What a driver reports after sending: ids to keep and, per signer, a link and/or token hash. */
export interface SignatureSendResult {
  providerRef?: string
  signers?: Record<string, { providerRef?: string; tokenHash?: string; link?: string }>
}

/** A signing event a provider reported (through its webhook). */
export type SignatureProviderEvent =
  | {
      type: 'signed' | 'declined'
      /** The provider's envelope id. */
      providerRef: string
      /** Which signer: the provider's id for them, or their email. */
      signer: { providerRef?: string; email?: string }
      at?: number
      reason?: string
      evidence?: Record<string, unknown>
    }
  | { type: 'expired' | 'cancelled'; providerRef: string; at?: number }

/**
 * A signature provider — or the built-in {@link linkDriver}. A provider driver
 * sends the document out, can cancel, hands back the signed file, and turns its
 * webhook calls into {@link SignatureProviderEvent}s (verifying their
 * signature first: throw to refuse one).
 */
export interface SignatureDriver {
  readonly name: string
  send(request: SignatureRequest, document: SignatureDocument): Promise<SignatureSendResult>
  cancel?(request: SignatureRequest): Promise<void>
  /** The signed file as the provider returns it (a stamped PDF). The link driver has none: the original is what was signed. */
  signedDocument?(request: SignatureRequest): Promise<Uint8Array>
  parseWebhook?(input: { headers: Record<string, string | string[] | undefined>; body: Buffer }): Promise<SignatureProviderEvent[]>
}

export interface SignaturesOptions {
  /** Default: an in-memory store (dev/tests). */
  store?: SignatureStore
  /** The drivers available; the first is the default. */
  drivers: SignatureDriver[]
  /**
   * Reads the document back — what the link driver shows the signer. Its
   * SHA-256 is checked against the one sent for signature: a changed document
   * is never shown (409 `SIGNATURE_DOCUMENT_CHANGED`).
   */
  loadDocument?: (request: SignatureRequest) => Promise<SignatureDocument>
  /** How long a request stays open. Default `'30d'`. */
  defaultExpiresIn?: DurationInput
  hooks?: HookBus
  now?: () => number
}

export interface NewSignatureRequest {
  title: string
  document: SignatureDocument
  signers: { name: string; email: string; order?: number }[]
  reference?: { type: string; id: string }
  message?: string
  /** A driver's name; default the first. */
  driver?: string
  expiresIn?: DurationInput
}

const MAX_SIGNERS = 50
const MAX_TEXT = 500
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

const sha256 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex')
/** The hash a link driver stores for a token (exported for custom drivers and stores). */
export const hashSigningToken = (token: string): string => sha256(`basalt:signature-token:${token}`)

const text = (value: unknown, name: string, max = MAX_TEXT): string => {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new SignatureInputError(`${name} must be a non-empty string of at most ${max} characters.`)
  }
  return value.trim()
}

const currentTenant = (): string | undefined => (tryCtx() as { tenant?: { id?: string } } | undefined)?.tenant?.id
const currentUser = (): string | undefined => (tryCtx() as { user?: { id?: string } } | undefined)?.user?.id

/** The signers whose turn it is: the lowest order that still has someone pending. */
export function signersInTurn(request: SignatureRequest): Signer[] {
  const pending = request.signers.filter((s) => s.status === 'pending')
  if (pending.length === 0) return []
  const order = Math.min(...pending.map((s) => s.order))
  return pending.filter((s) => s.order === order)
}

/**
 * Sends documents for signature and follows them to the end. Every request is
 * scoped to the tenant it was created in. State moves only forward — `sent` to
 * `signed`, `declined`, `expired` or `cancelled` — through an optimistic save,
 * so two signers acting at once never lose an update.
 */
export class Signatures {
  readonly store: SignatureStore
  private readonly drivers = new Map<string, SignatureDriver>()
  private readonly defaultDriver: string
  private readonly now: () => number

  constructor(private readonly options: SignaturesOptions) {
    if (!options?.drivers?.length) throw new TypeError('Signatures: at least one driver is required')
    for (const driver of options.drivers) {
      if (this.drivers.has(driver.name)) throw new TypeError(`Signatures: two drivers named "${driver.name}"`)
      this.drivers.set(driver.name, driver)
    }
    this.defaultDriver = options.drivers[0]!.name
    this.store = options.store ?? new MemorySignatureStore()
    this.now = options.now ?? Date.now
  }

  driver(name: string): SignatureDriver {
    const driver = this.drivers.get(name)
    if (!driver) throw new SignatureInputError(`Unknown signature driver "${name}".`)
    return driver
  }

  /**
   * Sends a document for signature. Returns the request and, for drivers that
   * make them (the link driver), each signer's link — keyed by signer id, to
   * email or show once. Links are secrets: they are not stored and not in hooks.
   */
  async request(input: NewSignatureRequest): Promise<{ request: SignatureRequest; links: Record<string, string> }> {
    const title = text(input?.title, 'title')
    const document = input.document
    if (!document || !(document.bytes instanceof Uint8Array) || document.bytes.byteLength === 0) throw new SignatureInputError('document.bytes is required.')
    if (!Array.isArray(input.signers) || input.signers.length === 0 || input.signers.length > MAX_SIGNERS) {
      throw new SignatureInputError(`signers must list 1 to ${MAX_SIGNERS} people.`)
    }
    const emails = new Set<string>()
    const signers: Signer[] = input.signers.map((s) => {
      const email = text(s?.email, 'signer email', 320).toLowerCase()
      if (!EMAIL.test(email)) throw new SignatureInputError(`"${email}" is not an email address.`)
      if (emails.has(email)) throw new SignatureInputError(`${email} is listed twice.`)
      emails.add(email)
      const order = s.order ?? 1
      if (!Number.isSafeInteger(order) || order < 1) throw new SignatureInputError('signer order must be a positive integer.')
      return { id: randomUUID(), name: text(s.name, 'signer name', 200), email, order, status: 'pending' }
    })
    const driverName = input.driver ?? this.defaultDriver
    const driver = this.driver(driverName)
    const now = this.now()
    const tenantId = currentTenant()
    const requestedBy = currentUser()
    const request: SignatureRequest = {
      id: randomUUID(),
      ...(tenantId !== undefined ? { tenantId } : {}),
      title,
      ...(input.reference ? { reference: { type: text(input.reference.type, 'reference.type', 64), id: text(input.reference.id, 'reference.id', 256) } } : {}),
      document: {
        name: text(document.name, 'document.name', 255),
        contentType: text(document.contentType, 'document.contentType', 128),
        sha256: sha256(document.bytes),
        size: document.bytes.byteLength,
      },
      signers,
      status: 'sent',
      driver: driverName,
      ...(input.message !== undefined ? { message: text(input.message, 'message', 2000) } : {}),
      ...(requestedBy !== undefined ? { requestedBy } : {}),
      createdAt: now,
      expiresAt: now + parseDuration(input.expiresIn ?? this.options.defaultExpiresIn ?? '30d'),
    }
    const sent = await driver.send(structuredClone(request), document)
    if (sent.providerRef !== undefined) request.providerRef = sent.providerRef
    const links: Record<string, string> = {}
    for (const signer of request.signers) {
      const result = sent.signers?.[signer.id]
      if (result?.providerRef !== undefined) signer.providerRef = result.providerRef
      if (result?.tokenHash !== undefined) signer.tokenHash = result.tokenHash
      if (result?.link !== undefined) links[signer.id] = result.link
    }
    await this.store.insert(request)
    await this.options.hooks?.emit('signature:requested', { request: structuredClone(request) })
    return { request, links }
  }

  /** A request of the current tenant, or `null`. */
  async get(id: string): Promise<SignatureRequest | null> {
    const request = await this.store.get(id)
    return request && this.visible(request) ? request : null
  }

  async list(query: Omit<SignatureListQuery, 'tenantId'> = {}): Promise<SignatureRequest[]> {
    const tenantId = currentTenant()
    return this.store.list({ ...query, ...(tenantId !== undefined ? { tenantId } : {}) })
  }

  /** Cancels an open request (and at the provider, when the driver can). */
  async cancel(id: string, reason?: string): Promise<SignatureRequest> {
    const request = await this.get(id)
    if (!request) throw new SignatureNotFoundError()
    const updated = await this.transition(request, (r) => {
      this.assertOpen(r)
      r.status = 'cancelled'
      if (reason !== undefined) r.cancelReason = text(reason, 'reason', 1000)
    })
    await this.driver(updated.driver).cancel?.(updated)
    await this.options.hooks?.emit('signature:cancelled', { request: updated })
    return updated
  }

  /** Expires open requests past their `expiresAt`. Run it from a scheduled job. Returns how many expired. */
  async expireDue(limit = 100): Promise<number> {
    const due = await this.store.dueForExpiry(this.now(), limit)
    let expired = 0
    for (const request of due) {
      try {
        const updated = await this.transition(request, (r) => {
          if (r.status !== 'sent') throw new SignatureClosedError(r.status)
          r.status = 'expired'
        })
        expired += 1
        await this.options.hooks?.emit('signature:expired', { request: updated })
      } catch (error) {
        if (!(error instanceof SignatureClosedError)) throw error
      }
    }
    return expired
  }

  /** The signed file: the provider's, or — for the link driver — the original, checked against its hash. */
  async signedDocument(id: string): Promise<Uint8Array> {
    const request = await this.get(id)
    if (!request) throw new SignatureNotFoundError()
    if (request.status !== 'signed') throw new SignatureClosedError(request.status)
    const driver = this.driver(request.driver)
    if (driver.signedDocument) return driver.signedDocument(request)
    return (await this.document(request)).bytes
  }

  /** The document as stored, refused if it no longer matches what was sent. */
  async document(request: SignatureRequest): Promise<SignatureDocument> {
    if (!this.options.loadDocument) throw new TypeError('Signatures: `loadDocument` is required to read documents back')
    const document = await this.options.loadDocument(request)
    if (sha256(document.bytes) !== request.document.sha256) throw new SignatureDocumentChangedError()
    return document
  }

  // ---- link signing (used by signingRoutes)

  /** The request and signer a link token belongs to — `SignatureNotFoundError` for any token that is not live. */
  async byToken(token: string): Promise<{ request: SignatureRequest; signer: Signer }> {
    if (typeof token !== 'string' || token.length < 20 || token.length > 200) throw new SignatureNotFoundError()
    const tokenHash = hashSigningToken(token)
    const request = await this.store.findByTokenHash(tokenHash)
    const signer = request?.signers.find((s) => s.tokenHash === tokenHash)
    if (!request || !signer || !this.visible(request)) throw new SignatureNotFoundError()
    return { request, signer }
  }

  /** Signs through a link. `evidence` is what the route saw (IP, user agent) plus what the signer typed. */
  async signWithToken(
    token: string,
    evidence: { typedName: string; consent: string; ip?: string; userAgent?: string; secondFactor?: { method: string; channel?: string } },
  ): Promise<SignatureRequest> {
    const { request } = await this.byToken(token)
    return this.sign(request, (r) => r.signers.find((s) => s.tokenHash === hashSigningToken(token)), {
      method: 'link',
      typedName: text(evidence.typedName, 'typedName', 200),
      consent: text(evidence.consent, 'consent', 2000),
      ...(evidence.ip !== undefined ? { ip: evidence.ip } : {}),
      ...(evidence.userAgent !== undefined ? { userAgent: evidence.userAgent.slice(0, 512) } : {}),
      ...(evidence.secondFactor !== undefined ? { secondFactor: evidence.secondFactor } : {}),
    })
  }

  async declineWithToken(token: string, input: { reason?: string; ip?: string; userAgent?: string }): Promise<SignatureRequest> {
    const { request } = await this.byToken(token)
    return this.decline(request, (r) => r.signers.find((s) => s.tokenHash === hashSigningToken(token)), {
      method: 'link',
      ...(input.reason !== undefined && input.reason !== '' ? { reason: text(input.reason, 'reason', 1000) } : {}),
      ...(input.ip !== undefined ? { ip: input.ip } : {}),
      ...(input.userAgent !== undefined ? { userAgent: input.userAgent.slice(0, 512) } : {}),
    })
  }

  // ---- provider events (used by signatureWebhookRoutes)

  /** Applies a provider's event to its request. Unknown envelopes are ignored (returns `false`). */
  async applyProviderEvent(driverName: string, event: SignatureProviderEvent): Promise<boolean> {
    const request = await this.store.findByProviderRef(driverName, event.providerRef)
    if (!request) return false
    const findSigner = (r: SignatureRequest): Signer | undefined =>
      event.type === 'signed' || event.type === 'declined'
        ? r.signers.find(
            (s) =>
              (event.signer.providerRef !== undefined && s.providerRef === event.signer.providerRef) ||
              (event.signer.email !== undefined && s.email === event.signer.email.toLowerCase()),
          )
        : undefined
    try {
      if (event.type === 'signed') {
        await this.sign(request, findSigner, { method: driverName, ...(event.evidence ? { provider: event.evidence } : {}), ...(event.at ? { at: event.at } : {}) })
      } else if (event.type === 'declined') {
        await this.decline(request, findSigner, { method: driverName, ...(event.reason ? { reason: event.reason } : {}), ...(event.at ? { at: event.at } : {}) })
      } else {
        const status = event.type
        const updated = await this.transition(request, (r) => {
          if (r.status !== 'sent') throw new SignatureClosedError(r.status)
          r.status = status
        })
        await this.options.hooks?.emit(status === 'expired' ? 'signature:expired' : 'signature:cancelled', { request: updated })
      }
    } catch (error) {
      // A replayed or late webhook for a request already closed is not an error.
      if (error instanceof SignatureClosedError) return false
      throw error
    }
    return true
  }

  // ---- internals

  private visible(request: SignatureRequest): boolean {
    const tenantId = currentTenant()
    return tenantId === undefined || request.tenantId === tenantId
  }

  private assertOpen(request: SignatureRequest): void {
    if (request.status === 'sent' && request.expiresAt <= this.now()) throw new SignatureClosedError('expired')
    if (request.status !== 'sent') throw new SignatureClosedError(request.status)
  }

  private async sign(
    request: SignatureRequest,
    pick: (r: SignatureRequest) => Signer | undefined,
    evidence: Omit<SignerEvidence, 'at' | 'documentSha256'> & { at?: number },
  ): Promise<SignatureRequest> {
    let signed: Signer | undefined
    const updated = await this.transition(request, (r) => {
      this.assertOpen(r)
      const signer = pick(r)
      if (!signer) throw new SignatureNotFoundError()
      if (signer.status !== 'pending') throw new SignatureClosedError(r.status)
      if (!signersInTurn(r).includes(signer)) throw new SignatureOutOfOrderError()
      signer.status = 'signed'
      signer.evidence = { ...evidence, at: evidence.at ?? this.now(), documentSha256: r.document.sha256 }
      if (r.signers.every((s) => s.status === 'signed')) {
        r.status = 'signed'
        r.completedAt = this.now()
      }
      signed = signer
    })
    await this.options.hooks?.emit('signature:signed', { request: updated, signer: signed! })
    if (updated.status === 'signed') await this.options.hooks?.emit('signature:completed', { request: updated })
    return updated
  }

  private async decline(
    request: SignatureRequest,
    pick: (r: SignatureRequest) => Signer | undefined,
    input: { method: string; reason?: string; ip?: string; userAgent?: string; at?: number },
  ): Promise<SignatureRequest> {
    let declined: Signer | undefined
    const updated = await this.transition(request, (r) => {
      this.assertOpen(r)
      const signer = pick(r)
      if (!signer || signer.status !== 'pending') throw new SignatureNotFoundError()
      signer.status = 'declined'
      if (input.reason !== undefined) signer.declineReason = input.reason
      signer.evidence = {
        method: input.method,
        at: input.at ?? this.now(),
        documentSha256: r.document.sha256,
        ...(input.ip !== undefined ? { ip: input.ip } : {}),
        ...(input.userAgent !== undefined ? { userAgent: input.userAgent } : {}),
      }
      r.status = 'declined'
      r.completedAt = this.now()
      declined = signer
    })
    await this.options.hooks?.emit('signature:declined', { request: updated, signer: declined! })
    return updated
  }

  /** Applies `mutate` to a fresh copy and saves it optimistically, re-reading on a concurrent change. */
  private async transition(request: SignatureRequest, mutate: (r: SignatureRequest) => void): Promise<SignatureRequest> {
    let current = request
    for (let attempt = 0; attempt < 5; attempt++) {
      const next = structuredClone(current)
      mutate(next)
      if (await this.store.save(next, current)) return next
      const fresh = await this.store.get(current.id)
      if (!fresh) throw new SignatureNotFoundError()
      current = fresh
    }
    throw new SignatureInputError('The signature request kept changing; try again.')
  }
}

export const SIGNATURES = createToken<Signatures>('signatures')

export type SignaturesPluginOptions = Omit<SignaturesOptions, 'hooks'>

/** Registers {@link Signatures} under `SIGNATURES`, wired to the app's hooks. */
export function signaturesPlugin(options: SignaturesPluginOptions) {
  return definePlugin({
    name: 'basalt:signatures',
    register({ container, hooks }) {
      const signatures = new Signatures({ ...options, hooks })
      container.singleton(SIGNATURES, () => signatures)
    },
  })
}
