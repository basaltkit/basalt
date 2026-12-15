import { BasaltError } from '@basaltkit/core'

export type SignatureStatus = 'sent' | 'signed' | 'declined' | 'expired' | 'cancelled'
export type SignerStatus = 'pending' | 'signed' | 'declined'

/** What was recorded when a signer signed or declined — the evidence a dispute reads. */
export interface SignerEvidence {
  /** When (epoch ms). */
  at: number
  /** `link` for the built-in driver; a provider's name otherwise. */
  method: string
  /** SHA-256 (hex) of the exact document the signer was shown. */
  documentSha256: string
  ip?: string
  userAgent?: string
  /** The name the signer typed to sign (link driver). */
  typedName?: string
  /** The consent text the signer accepted (link driver). */
  consent?: string
  /** A second factor checked before signing — e.g. `{ method: 'otp', channel: 'sms' }` (link driver with `signingRoutes({ otp })`). */
  secondFactor?: { method: string; channel?: string }
  /** Anything a provider reports (its own audit id, certificate serial, …). */
  provider?: Record<string, unknown>
}

export interface Signer {
  id: string
  name: string
  email: string
  /** Signing order: lower first; signers with the same order sign in parallel. Default 1. */
  order: number
  status: SignerStatus
  /** Link driver: SHA-256 of the signer's one-time token. Never the token. */
  tokenHash?: string
  /** A provider's id for this signer. */
  providerRef?: string
  declineReason?: string
  evidence?: SignerEvidence
}

export interface SignatureRequest {
  id: string
  tenantId?: string
  title: string
  /** What the app is signing — `{ type: 'document', id: 'doc_42' }` — to find it again. */
  reference?: { type: string; id: string }
  document: { name: string; contentType: string; sha256: string; size: number }
  signers: Signer[]
  status: SignatureStatus
  /** The driver that carries it. */
  driver: string
  /** The provider's id for the envelope. */
  providerRef?: string
  message?: string
  requestedBy?: string
  createdAt: number
  expiresAt: number
  completedAt?: number
  cancelReason?: string
}

export class SignatureError extends BasaltError {
  constructor(
    code: string,
    message: string,
    readonly status: number,
  ) {
    super(code, message)
  }
}

/** 404 `SIGNATURE_NOT_FOUND` — also for an unknown, used or expired link: a link never tells which. */
export class SignatureNotFoundError extends SignatureError {
  constructor() {
    super('SIGNATURE_NOT_FOUND', 'Signature request not found.', 404)
  }
}

/** 409 `SIGNATURE_NOT_OPEN`: the request is already signed, declined, expired or cancelled. */
export class SignatureClosedError extends SignatureError {
  constructor(status: SignatureStatus) {
    super('SIGNATURE_NOT_OPEN', `The signature request is ${status}.`, 409)
  }
}

/** 409 `SIGNATURE_NOT_YOUR_TURN`: an earlier signer in the order has not signed yet. */
export class SignatureOutOfOrderError extends SignatureError {
  constructor() {
    super('SIGNATURE_NOT_YOUR_TURN', 'Another signer must sign first.', 409)
  }
}

/** 409 `SIGNATURE_DOCUMENT_CHANGED`: the stored document no longer matches the one sent for signature. */
export class SignatureDocumentChangedError extends SignatureError {
  constructor() {
    super('SIGNATURE_DOCUMENT_CHANGED', 'The document changed after it was sent for signature.', 409)
  }
}

export class SignatureInputError extends SignatureError {
  constructor(message: string) {
    super('SIGNATURE_INVALID_INPUT', message, 400)
  }
}
