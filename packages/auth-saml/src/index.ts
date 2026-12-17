import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createRequire } from 'node:module'
import { BasaltError, createToken, ctx, definePlugin, isProductionEnvironment, type Container } from '@basaltkit/core'
import { AUTH, deliverLogin, federatedLogin, handleFederatedFailure, type FederatedFailureHook, PerTenant, type Auth, type LoginDelivery, type ProvidersSource, type PublicUser, type SocialMfa, type TokenPair } from '@basaltkit/auth'
import { route, type BasaltRoute } from '@basaltkit/http'
import { z } from 'zod'
import { generateServiceProviderMetadata, SAML } from '@node-saml/node-saml'

export class SamlProviderUnknownError extends BasaltError {
  readonly status = 404
  constructor(name: string) {
    super('AUTH_SAML_UNKNOWN_PROVIDER', `Unknown SAML provider "${name}".`)
  }
}

export class SamlResponseInvalidError extends BasaltError {
  readonly status = 400
  constructor(detail = 'the assertion could not be validated') {
    super('AUTH_SAML_RESPONSE_INVALID', `SAML login failed: ${detail}.`)
  }
}

/** Thrown at boot when the SAML configuration is unsafe (see {@link SamlProvider.allowedEmailDomains}). */
export class SamlProviderConfigError extends BasaltError {
  readonly status = 500
  constructor(detail: string) {
    super('AUTH_SAML_PROVIDER_CONFIG', `Unsafe SAML configuration: ${detail}.`)
  }
}

/** The subset of a node-saml profile we read. */
export interface SamlProfile {
  nameID?: string
  email?: string
  [claim: string]: unknown
}

/**
 * The node-saml surface this package uses — kept minimal so the underlying
 * library (which does the XML-DSig verification) is injectable in tests.
 */
export interface SamlClient {
  getAuthorizeUrlAsync(relayState: string, host: string | undefined, options: Record<string, unknown>): Promise<string>
  validatePostResponseAsync(container: Record<string, string>): Promise<{ profile: SamlProfile | null; loggedOut: boolean }>
  generateServiceProviderMetadata(decryptionCert: string | null, signingCert?: string | null): string
  /** Single logout (optional: only a provider with `logoutUrl` uses them). */
  getLogoutUrlAsync?(user: SamlProfile, relayState: string, options: Record<string, unknown>): Promise<string>
  getLogoutResponseUrlAsync?(request: SamlProfile, relayState: string, options: Record<string, unknown>, success: boolean): Promise<string>
  validateRedirectAsync?(query: Record<string, string>, originalQuery: string): Promise<{ profile: SamlProfile | null; loggedOut: boolean }>
  validatePostRequestAsync?(container: Record<string, string>): Promise<{ profile: SamlProfile | null; loggedOut: boolean }>
}

export interface SamlProvider {
  name: string
  /** IdP Single-Sign-On URL (HTTP-Redirect binding). */
  entryPoint: string
  /** IdP signing certificate(s) (PEM). Used to verify the assertion signature. */
  idpCert: string | string[]
  /** SP entity id (this app's issuer). */
  issuer: string
  /**
   * The IdP's entity id. When set, a response or assertion issued by anyone
   * else is refused — pin it whenever several IdPs could share a certificate
   * (one Entra ID per customer tenant). Default: not checked.
   */
  idpIssuer?: string
  /**
   * The audience the assertion must be restricted to. Default: {@link issuer}
   * (node-saml checks the `AudienceRestriction` against it).
   */
  audience?: string
  /**
   * An account with MFA enabled: `'required'` (default) asks for its code after
   * the assertion (`AUTH_MFA_REQUIRED` with a `challenge`; see the routes'
   * `mfaRedirect`). `'provider'` counts this IdP's own second factor as the
   * session's (`amr: ['fed', 'mfa']`, so step-up and `requireMfa` accept it);
   * `'skip'` asks for no code but the session is not two-factor. Either only
   * for an IdP that enforces MFA. See `SocialMfa` in `@basaltkit/auth`.
   */
  mfa?: SocialMfa
  /** ACS URL the IdP POSTs the SAMLResponse to. */
  callbackUrl: string
  /**
   * The IdP's Single Logout URL. Setting it turns on single logout for this
   * provider: `samlRoutes` serve `POST /auth/saml/:provider/logout` (this app
   * starts it) and `/auth/saml/:provider/slo` (the IdP's LogoutRequest, and its
   * LogoutResponse to ours). See {@link Saml.singleLogout}.
   */
  logoutUrl?: string
  /** This app's SLO endpoint, as registered with the IdP (`…/auth/saml/:provider/slo`). Required with `logoutUrl`. */
  logoutCallbackUrl?: string
  /**
   * PEM private key this app signs its LogoutRequest and LogoutResponse with
   * (most IdPs require signed logout messages). The IdP needs the matching
   * certificate.
   */
  privateKey?: string
  /**
   * Attribute to read the email from. When set, ONLY this attribute is read (an
   * assertion without it is refused — no silent fallback to another claim or the
   * NameID). Default: `email` / common email claims / an email-shaped NameID.
   */
  emailAttribute?: string
  /**
   * Require the whole `<Response>` to be signed, on top of the assertion (which
   * is always required to be signed). Default `true`. Some IdPs (AD FS, Entra ID
   * by default) sign only the assertion — set `false` for those.
   */
  wantAuthnResponseSigned?: boolean
  /**
   * Clock skew tolerated on `NotBefore` / `NotOnOrAfter`, ms. Default 0 (node-saml's
   * default); at most 5 minutes.
   */
  acceptedClockSkewMs?: number
  /**
   * Email domains this IdP is trusted to assert (exact, case-insensitive match on
   * the part after `@`; list subdomains explicitly). An assertion for any other
   * domain is rejected with `AUTH_SAML_RESPONSE_INVALID`.
   *
   * In B2B SaaS each customer's IdP admin controls what their IdP signs, so without
   * this list one customer's IdP could log in as another customer's users. It is
   * **required** when more than one provider is configured, unless the provider
   * explicitly sets {@link allowAnyEmailDomain}.
   */
  allowedEmailDomains?: string[]
  /**
   * Explicit opt-out of {@link allowedEmailDomains} when several providers are
   * configured: this IdP may assert **any** email. Only for an IdP you fully control.
   */
  allowAnyEmailDomain?: true
  /**
   * XML-DSig `SignatureMethod/@Algorithm` URIs accepted on the response and the
   * assertion. Replaces the default {@link DEFAULT_SAML_SIGNATURE_ALGORITHMS}
   * (RSA-SHA256/384/512, ECDSA-SHA256/384/512). Every `SignatureMethod` in the
   * response must be listed, otherwise it is refused with `AUTH_SAML_RESPONSE_INVALID`.
   */
  signatureAlgorithms?: string[]
  /**
   * XML-DSig `DigestMethod/@Algorithm` URIs accepted. Replaces the default
   * {@link DEFAULT_SAML_DIGEST_ALGORITHMS} (SHA-256/384/512).
   */
  digestAlgorithms?: string[]
  /**
   * Legacy opt-in: also accept SHA-1 (`rsa-sha1` signatures, `sha1` digests) on
   * top of the default algorithm lists. SHA-1 is collision-broken; enable it only
   * for an IdP that cannot sign with SHA-256, and plan to turn it off.
   */
  allowSha1?: true
}

export interface SamlOptions {
  /**
   * Factory for the underlying SAML client. Default: `@node-saml/node-saml`.
   * Injectable for tests so the crypto path is exercised by the real library
   * in production but stubbed in unit tests.
   */
  createClient?: (provider: SamlProvider) => SamlClient
  /** Host used when building the AuthnRequest (optional). */
  host?: string
  /**
   * Assertion-replay protection. Default `'always'`: every response must carry an
   * `InResponseTo` matching an AuthnRequest this SP issued and not yet consumed, so
   * unsolicited (IdP-initiated) responses are refused. Set `'ifPresent'` to opt in
   * to IdP-initiated SSO (or `'never'`); consumed assertion ids are then also kept in
   * {@link assertionReplayCache} so a captured response cannot be re-posted.
   *
   * The request ids live in `cacheProvider` — node-saml's **in-process** cache by
   * default. Across several replicas without sticky sessions, a login started on
   * one replica and returning to another will fail with `AUTH_SAML_RESPONSE_INVALID`;
   * pass a shared `cacheProvider` (Redis, your database…), or set `'never'` to opt
   * out and accept the replay window.
   */
  validateInResponseTo?: ValidateInResponseToMode
  /** Shared store for outstanding AuthnRequest ids — required on multi-replica deployments. */
  cacheProvider?: SamlCacheProvider
  /**
   * Single-use store for consumed assertion ids. Default: an in-process map
   * (entries expire with the assertion). Pass a shared one (Redis `SET NX PX`, a
   * unique DB row…) on multi-replica deployments that opt in to IdP-initiated SSO.
   */
  assertionReplayCache?: SamlAssertionReplayCache
  /**
   * Bind every SP-initiated login to the browser that started it (login-CSRF
   * protection). Default `true`: {@link Saml.authorize} returns a random
   * `binding` to keep in an HttpOnly cookie ({@link samlRoutes} does) and sends
   * its hash as the `RelayState`; {@link Saml.consume} refuses a response whose
   * `RelayState` does not match the binding presented with it — so a
   * SAMLResponse the attacker obtained for their own account cannot be posted
   * from a victim's browser. Enforced with `validateInResponseTo: 'always'` (the
   * default); IdP-initiated SSO (`'ifPresent'` / `'never'`) cannot be bound to a
   * browser and is login-CSRF-able by nature. `false` opts out.
   */
  bindToBrowser?: boolean
}

/** Single-use store for consumed assertion ids. */
export interface SamlAssertionReplayCache {
  /**
   * Atomically records `key` for `ttlMs`. Resolves `true` when the key was not
   * present (first use), `false` when it was already consumed.
   */
  consume(key: string, ttlMs: number): Promise<boolean>
}

/** In-process {@link SamlAssertionReplayCache} (per replica). */
export class MemoryAssertionReplayCache implements SamlAssertionReplayCache {
  private readonly seen = new Map<string, number>()
  constructor(private readonly now: () => number = Date.now) {}

  async consume(key: string, ttlMs: number): Promise<boolean> {
    const now = this.now()
    for (const [k, exp] of this.seen) if (exp <= now) this.seen.delete(k)
    if (this.seen.has(key)) return false
    this.seen.set(key, now + ttlMs)
    return true
  }
}

/**
 * Replay protection: bind each SAMLResponse to an AuthnRequest this SP issued.
 * `always` (the default here — node-saml's own default is `never`) rejects a
 * response whose `InResponseTo` is missing, unknown or already consumed, closing
 * the window in which a captured assertion can be replayed until its
 * `NotOnOrAfter`. `ifPresent` additionally accepts unsolicited (IdP-initiated)
 * responses — an explicit opt-in.
 */
export type ValidateInResponseToMode = 'never' | 'ifPresent' | 'always'

/** node-saml's request-id cache contract, re-exported so apps can supply a shared one. */
export interface SamlCacheProvider {
  saveAsync(key: string, value: string): Promise<unknown>
  getAsync(key: string): Promise<string | null>
  removeAsync(key: string | null): Promise<string | null>
}

/**
 * The node-saml configuration this package builds for a provider. Exported so the
 * security-relevant defaults are assertable without constructing a real client.
 */
export function samlClientConfig(p: SamlProvider, options: SamlOptions = {}): Record<string, unknown> {
  const skew = p.acceptedClockSkewMs
  if (skew !== undefined && (!Number.isSafeInteger(skew) || skew < 0 || skew > MAX_CLOCK_SKEW_MS)) {
    throw new SamlProviderConfigError(`provider "${p.name}" has an acceptedClockSkewMs outside 0..${MAX_CLOCK_SKEW_MS}`)
  }
  if (p.logoutUrl !== undefined && !p.logoutCallbackUrl) {
    throw new SamlProviderConfigError(`provider "${p.name}" sets logoutUrl without logoutCallbackUrl (this app's SLO endpoint)`)
  }
  return {
    callbackUrl: p.callbackUrl,
    entryPoint: p.entryPoint,
    issuer: p.issuer,
    idpCert: p.idpCert,
    ...(p.idpIssuer !== undefined ? { idpIssuer: p.idpIssuer } : {}),
    ...(p.audience !== undefined ? { audience: p.audience } : {}),
    // Require the IdP to sign assertions — never trust an unsigned response.
    wantAssertionsSigned: true,
    // The envelope signature on top (node-saml's default); opt-out for IdPs that sign only the assertion.
    wantAuthnResponseSigned: p.wantAuthnResponseSigned ?? true,
    ...(skew !== undefined ? { acceptedClockSkewMs: skew } : {}),
    // Algorithms for what this SP signs (AuthnRequests, when a signing key is set);
    // node-saml defaults to SHA-1. Verification-side algorithms: see SamlProvider.signatureAlgorithms.
    signatureAlgorithm: 'sha256',
    digestAlgorithm: 'sha256',
    // Reject replays of a captured assertion (see ValidateInResponseToMode).
    validateInResponseTo: options.validateInResponseTo ?? 'always',
    ...(options.cacheProvider ? { cacheProvider: options.cacheProvider } : {}),
    ...(p.logoutUrl !== undefined ? { logoutUrl: p.logoutUrl } : {}),
    ...(p.logoutCallbackUrl !== undefined ? { logoutCallbackUrl: p.logoutCallbackUrl } : {}),
    ...(p.privateKey !== undefined ? { privateKey: p.privateKey } : {}),
  }
}

const XMLDSIG = 'http://www.w3.org/2000/09/xmldsig#'
const XMLDSIG_MORE = 'http://www.w3.org/2001/04/xmldsig-more#'
const XMLENC = 'http://www.w3.org/2001/04/xmlenc#'

/** `SignatureMethod` algorithms accepted by default: RSA and ECDSA over SHA-256/384/512. */
export const DEFAULT_SAML_SIGNATURE_ALGORITHMS: readonly string[] = Object.freeze([
  `${XMLDSIG_MORE}rsa-sha256`,
  `${XMLDSIG_MORE}rsa-sha384`,
  `${XMLDSIG_MORE}rsa-sha512`,
  `${XMLDSIG_MORE}ecdsa-sha256`,
  `${XMLDSIG_MORE}ecdsa-sha384`,
  `${XMLDSIG_MORE}ecdsa-sha512`,
])

/** `DigestMethod` algorithms accepted by default: SHA-256/384/512. */
export const DEFAULT_SAML_DIGEST_ALGORITHMS: readonly string[] = Object.freeze([
  `${XMLENC}sha256`,
  `${XMLDSIG_MORE}sha384`,
  `${XMLENC}sha512`,
])

/** Added by {@link SamlProvider.allowSha1}. */
const SHA1_SIGNATURE_ALGORITHMS = [`${XMLDSIG}rsa-sha1`, `${XMLDSIG_MORE}ecdsa-sha1`]
const SHA1_DIGEST_ALGORITHMS = [`${XMLDSIG}sha1`]

/** The XML-DSig algorithms a provider's responses may use. */
export interface SamlAlgorithmPolicy {
  signatureAlgorithms: ReadonlySet<string>
  digestAlgorithms: ReadonlySet<string>
}

/**
 * The effective {@link SamlAlgorithmPolicy} of a provider. Throws
 * {@link SamlProviderConfigError} on an empty or non-string algorithm list.
 */
export function samlAlgorithmPolicy(p: SamlProvider): SamlAlgorithmPolicy {
  const list = (value: unknown, field: string, fallback: readonly string[], sha1: string[]): Set<string> => {
    if (value === undefined) return new Set(p.allowSha1 === true ? [...fallback, ...sha1] : fallback)
    if (!Array.isArray(value) || value.length === 0 || !value.every((a) => typeof a === 'string' && a.length > 0)) {
      throw new SamlProviderConfigError(`provider "${p.name}" has an invalid ${field} list`)
    }
    return new Set(p.allowSha1 === true ? [...(value as string[]), ...sha1] : (value as string[]))
  }
  return {
    signatureAlgorithms: list(p.signatureAlgorithms, 'signatureAlgorithms', DEFAULT_SAML_SIGNATURE_ALGORITHMS, SHA1_SIGNATURE_ALGORITHMS),
    digestAlgorithms: list(p.digestAlgorithms, 'digestAlgorithms', DEFAULT_SAML_DIGEST_ALGORITHMS, SHA1_DIGEST_ALGORITHMS),
  }
}

/** The DOM surface of `@xmldom/xmldom` read by {@link assertSamlResponseAlgorithms}. */
interface XmlAttr {
  localName?: string | null
  name: string
  value: string
}
interface XmlElement {
  localName?: string | null
  tagName: string
  attributes: { length: number; [i: number]: XmlAttr }
}
interface XmlDocument {
  documentElement?: XmlElement | null
  doctype?: unknown
  getElementsByTagName(name: string): { length: number; [i: number]: XmlElement }
}
type XmlDomParser = new (options: {
  locator: object
  errorHandler: { warning?: (msg: string) => void; error: (msg: string) => void; fatalError: (msg: string) => void }
}) => { parseFromString(xml: string, mime: string): XmlDocument }

let domParser: XmlDomParser | undefined
/**
 * The same `@xmldom/xmldom` DOMParser node-saml parses the response with, resolved
 * through node-saml (its hard dependency) so both see the identical tree.
 */
function loadDomParser(): XmlDomParser {
  if (!domParser) {
    const require = createRequire(import.meta.url)
    const fromNodeSaml = createRequire(require.resolve('@node-saml/node-saml'))
    domParser = (fromNodeSaml('@xmldom/xmldom') as { DOMParser: XmlDomParser }).DOMParser
  }
  return domParser
}

const localNameOf = (node: { localName?: string | null; name?: string; tagName?: string }): string => {
  if (node.localName) return node.localName
  const qname = node.tagName ?? node.name ?? ''
  return qname.slice(qname.indexOf(':') + 1)
}

/**
 * Refuses a base64 `SAMLResponse` that uses an XML-DSig algorithm outside
 * `policy`, or that carries a DOCTYPE / entity declarations. Every
 * `SignatureMethod` and `DigestMethod` element — in any namespace or prefix, at
 * any depth (response envelope and assertion signatures alike) — must carry
 * `Algorithm` attributes that are all in the allowlist. Elements are matched by
 * local name and attributes by local name, as xml-crypto does, so no spelling
 * that the verifier would honour escapes the check. Throws
 * {@link SamlResponseInvalidError}.
 */
export function assertSamlResponseAlgorithms(samlResponse: string, policy: SamlAlgorithmPolicy): void {
  // Decoded exactly as node-saml does.
  const xml = Buffer.from(samlResponse, 'base64').toString('utf8')
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new SamlResponseInvalidError('the response carries a DOCTYPE')
  let doc: XmlDocument
  try {
    const fail = (msg: string): never => {
      throw new Error(msg)
    }
    doc = new (loadDomParser())({ locator: {}, errorHandler: { error: fail, fatalError: fail } }).parseFromString(
      xml,
      'text/xml',
    )
  } catch {
    throw new SamlResponseInvalidError('the response is not well-formed XML')
  }
  if (!doc.documentElement) throw new SamlResponseInvalidError('the response is not well-formed XML')
  if (doc.doctype) throw new SamlResponseInvalidError('the response carries a DOCTYPE')
  const elements = doc.getElementsByTagName('*')
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i]!
    const name = localNameOf(el)
    const allowed =
      name === 'SignatureMethod' ? policy.signatureAlgorithms : name === 'DigestMethod' ? policy.digestAlgorithms : undefined
    if (!allowed) continue
    let seen = 0
    for (let j = 0; j < el.attributes.length; j++) {
      const attr = el.attributes[j]!
      if (localNameOf(attr) !== 'Algorithm') continue
      seen++
      if (!allowed.has(attr.value)) {
        throw new SamlResponseInvalidError(`the ${name} algorithm is not allowed`)
      }
    }
    if (seen === 0) throw new SamlResponseInvalidError(`a ${name} has no Algorithm`)
  }
}

/** Upper bound on {@link SamlProvider.acceptedClockSkewMs}. */
const MAX_CLOCK_SKEW_MS = 5 * 60_000

/** First @node-saml/node-saml release without CVE-2025-54369 / CVE-2025-54419 (signature bypass). */
const MIN_NODE_SAML = [5, 1, 0] as const

/**
 * Throws {@link SamlProviderConfigError} when `version` is below the first
 * @node-saml/node-saml release free of the known signature-bypass CVEs.
 */
export function assertSafeNodeSamlVersion(version: string): void {
  const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(version)
  const v = parts ? [Number(parts[1]), Number(parts[2]), Number(parts[3])] : null
  const ok =
    v !== null &&
    (v[0]! !== MIN_NODE_SAML[0]
      ? v[0]! > MIN_NODE_SAML[0]
      : v[1]! !== MIN_NODE_SAML[1]
        ? v[1]! > MIN_NODE_SAML[1]
        : v[2]! >= MIN_NODE_SAML[2])
  if (!ok) {
    throw new SamlProviderConfigError(
      `@node-saml/node-saml ${version} has known signature-bypass vulnerabilities; upgrade to >= ${MIN_NODE_SAML.join('.')}`,
    )
  }
}

function installedNodeSamlVersion(): string | undefined {
  try {
    const pkg = createRequire(import.meta.url)('@node-saml/node-saml/package.json') as { version?: unknown }
    return typeof pkg.version === 'string' ? pkg.version : undefined
  } catch {
    return undefined // bundled / unresolvable — the peer range is the primary control
  }
}

function defaultCreateClient(p: SamlProvider, options: SamlOptions): SamlClient {
  return new SAML(
    samlClientConfig(p, options) as unknown as ConstructorParameters<typeof SAML>[0],
  ) as unknown as SamlClient
}

const EMAIL_NAMEID_FORMAT = 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress'

/** The provider has no single logout (`logoutUrl`). */
export class SamlSingleLogoutUnavailableError extends BasaltError {
  readonly status = 404
  constructor(provider: string) {
    super('AUTH_SAML_SLO_UNAVAILABLE', `Single logout is not configured for "${provider}".`)
  }
}

const EMAIL_CLAIMS = [
  'email',
  'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress',
  'urn:oid:0.9.2342.19200300.100.1.3',
]

/** Extracts the user's email from a validated assertion. */
export function extractEmail(profile: SamlProfile, attribute?: string): string | undefined {
  if (attribute) {
    // An explicitly configured attribute is the only source: falling back to
    // another claim (or a NameID the user may be able to shape) would log in
    // an identity the app never agreed to trust.
    const v = profile[attribute]
    return typeof v === 'string' && v.includes('@') ? v : undefined
  }
  for (const key of EMAIL_CLAIMS) {
    const v = profile[key]
    if (typeof v === 'string' && v.includes('@')) return v
  }
  if (typeof profile.nameID === 'string' && profile.nameID.includes('@')) return profile.nameID
  return undefined
}

const DOMAIN_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/

function normalizeAllowedDomains(p: SamlProvider): Set<string> | undefined {
  if (p.allowedEmailDomains === undefined) return undefined
  if (!Array.isArray(p.allowedEmailDomains) || p.allowedEmailDomains.length === 0) {
    throw new SamlProviderConfigError(`provider "${p.name}" has an empty allowedEmailDomains list`)
  }
  const out = new Set<string>()
  for (const d of p.allowedEmailDomains) {
    const n = typeof d === 'string' ? d.toLowerCase() : ''
    if (!DOMAIN_RE.test(n)) {
      throw new SamlProviderConfigError(`provider "${p.name}" has an invalid allowedEmailDomains entry ${JSON.stringify(d)}`)
    }
    out.add(n)
  }
  return out
}

/** The domain of a single-`@`, whitespace/control-free email, lowercased; otherwise `undefined`. */
function emailDomain(email: string): string | undefined {
  if (/[\s\p{Cc}\p{Cf}]/u.test(email)) return undefined
  const at = email.indexOf('@')
  if (at <= 0 || at !== email.lastIndexOf('@')) return undefined
  return email.slice(at + 1).toLowerCase()
}

/** The assertion's `ID` (or a digest of its XML), used as the single-use key. */
function assertionKey(profile: SamlProfile): string | undefined {
  const getAssertion = profile['getAssertion']
  if (typeof getAssertion === 'function') {
    const doc = (getAssertion as () => unknown).call(profile) as { Assertion?: { $?: { ID?: unknown } } } | undefined
    const id = doc?.Assertion?.$?.ID
    if (typeof id === 'string' && id) return `id:${id}`
  }
  const getXml = profile['getAssertionXml']
  if (typeof getXml === 'function') {
    const xml = (getXml as () => unknown).call(profile)
    if (typeof xml === 'string' && xml) return `sha256:${createHash('sha256').update(xml).digest('hex')}`
  }
  return undefined
}

const DEFAULT_REPLAY_TTL_MS = 60 * 60_000
const MAX_REPLAY_TTL_MS = 24 * 60 * 60_000
/** Margin kept past `NotOnOrAfter`, covering clock skew between the IdP and replicas. */
const REPLAY_SKEW_MS = 5 * 60_000

/**
 * The instant after which the assertion is no longer accepted, from
 * `Conditions/@NotOnOrAfter`, or `undefined` when it carries none (node-saml then
 * applies no time bound at all to an unsolicited response).
 */
function assertionExpiry(profile: SamlProfile): number | undefined {
  const getAssertion = profile['getAssertion']
  if (typeof getAssertion !== 'function') return undefined
  const doc = (getAssertion as () => unknown).call(profile) as
    | { Assertion?: { Conditions?: Array<{ $?: { NotOnOrAfter?: unknown } }> } }
    | undefined
  const noa = doc?.Assertion?.Conditions?.[0]?.$?.NotOnOrAfter
  const t = typeof noa === 'string' ? Date.parse(noa) : NaN
  return Number.isFinite(t) ? t : undefined
}

const sha256 = (value: string): string => createHash('sha256').update(value).digest('base64url')
const safeEqual = (a: string, b: string): boolean => {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/** The `RelayState` sent to the IdP for a browser `binding` (its SHA-256, so the cookie value never leaves the SP). */
export function samlRelayStateFor(binding: string): string {
  return sha256(binding)
}

/**
 * SAML 2.0 SP-initiated SSO. Signature verification, canonicalization and the
 * SAML protocol are delegated to `@node-saml/node-saml`; this only wires the
 * result into {@link Auth.socialLogin}. A validated assertion is trusted, so the
 * user is logged in with `emailVerified: true`.
 */
export class Saml {
  private readonly providers = new Map<string, SamlProvider>()
  private readonly clients = new Map<string, SamlClient>()
  private readonly allowedDomains = new Map<string, Set<string>>()
  private readonly algorithms = new Map<string, SamlAlgorithmPolicy>()
  private readonly replay: SamlAssertionReplayCache

  constructor(
    private readonly auth: Auth,
    providers: readonly SamlProvider[],
    private readonly options: SamlOptions = {},
  ) {
    if (!options.createClient) {
      const version = installedNodeSamlVersion()
      if (version) assertSafeNodeSamlVersion(version)
    }
    const seen = new Set<string>()
    for (const p of providers) {
      // A duplicate name would silently pair one entry's IdP with another's allowlist.
      if (seen.has(p.name)) throw new SamlProviderConfigError(`provider "${p.name}" is configured more than once`)
      seen.add(p.name)
      this.algorithms.set(p.name, samlAlgorithmPolicy(p))
      const domains = normalizeAllowedDomains(p)
      if (domains) this.allowedDomains.set(p.name, domains)
      else if (providers.length > 1 && p.allowAnyEmailDomain !== true) {
        throw new SamlProviderConfigError(
          `provider "${p.name}" has no allowedEmailDomains; with several IdPs each one must be restricted to its ` +
            'own email domains (or set allowAnyEmailDomain: true for an IdP you fully control)',
        )
      }
    }
    this.replay = options.assertionReplayCache ?? new MemoryAssertionReplayCache()
    const create = options.createClient ?? ((p: SamlProvider) => defaultCreateClient(p, options))
    for (const p of providers) {
      this.providers.set(p.name, p)
      this.clients.set(p.name, create(p))
    }
  }

  names(): string[] {
    return [...this.clients.keys()]
  }

  private lookup(name: string): { provider: SamlProvider; client: SamlClient } {
    const provider = this.providers.get(name)
    const client = this.clients.get(name)
    if (!provider || !client) throw new SamlProviderUnknownError(name)
    return { provider, client }
  }

  /** Whether {@link consume} requires the browser binding (see {@link SamlOptions.bindToBrowser}). */
  get bindsToBrowser(): boolean {
    return this.options.bindToBrowser !== false && (this.options.validateInResponseTo ?? 'always') === 'always'
  }

  /**
   * Starts an SP-initiated login bound to the browser: returns the IdP redirect
   * URL and the `binding` to keep in an HttpOnly cookie until the ACS POST
   * (pass it back to {@link consume}).
   */
  async authorize(name: string): Promise<{ url: string; binding: string }> {
    const binding = randomBytes(32).toString('base64url')
    return { url: await this.loginUrl(name, samlRelayStateFor(binding)), binding }
  }

  /**
   * The IdP redirect URL with a caller-chosen `RelayState`. Low level: when
   * {@link bindsToBrowser} is on, the response is only accepted if `relayState`
   * is `samlRelayStateFor(binding)` for the binding given to {@link consume} —
   * prefer {@link authorize}.
   */
  loginUrl(name: string, relayState = ''): Promise<string> {
    return this.lookup(name).client.getAuthorizeUrlAsync(relayState, this.options.host, {})
  }

  /**
   * Validates a posted SAMLResponse and logs the user in by email. With
   * {@link bindsToBrowser} on (the default), `options.binding` must be the one
   * {@link authorize} returned to this browser.
   */
  async consume(
    name: string,
    body: { SAMLResponse: string; RelayState?: string },
    options: { binding?: string | undefined } = {},
  ): Promise<{ user: PublicUser; tokens: TokenPair; created: boolean }> {
    const { provider, client } = this.lookup(name)
    if (this.bindsToBrowser) {
      const { binding } = options
      if (
        typeof binding !== 'string' ||
        binding.length < 32 ||
        typeof body.RelayState !== 'string' ||
        !safeEqual(samlRelayStateFor(binding), body.RelayState)
      ) {
        throw new SamlResponseInvalidError('the response is not bound to the browser that started the login')
      }
    }
    // node-saml 5 verifies with any algorithm xml-crypto knows (SHA-1 included) and
    // has no verification-side option, so the allowlist is enforced before it runs.
    assertSamlResponseAlgorithms(body.SAMLResponse, this.algorithms.get(provider.name)!)
    let result: { profile: SamlProfile | null; loggedOut: boolean }
    try {
      result = await client.validatePostResponseAsync({
        SAMLResponse: body.SAMLResponse,
        ...(body.RelayState ? { RelayState: body.RelayState } : {}),
      })
    } catch {
      // node-saml throws plain Errors for every invalid input (bad signature,
      // malformed XML, unknown InResponseTo, encrypted assertion without a key…):
      // all of them are the client's fault, never a 500.
      throw new SamlResponseInvalidError()
    }
    const { profile } = result
    if (!profile) throw new SamlResponseInvalidError()
    const email = extractEmail(profile, provider.emailAttribute)
    if (!email) throw new SamlResponseInvalidError('no email in the assertion')
    const allowed = this.allowedDomains.get(provider.name)
    if (allowed) {
      const domain = emailDomain(email)
      if (!domain || !allowed.has(domain)) {
        throw new SamlResponseInvalidError('the identity provider is not trusted for this email domain')
      }
    }
    // Single-use assertions. With `validateInResponseTo: 'always'` node-saml already
    // consumes the AuthnRequest id; this also covers the IdP-initiated opt-in.
    const bound = (this.options.validateInResponseTo ?? 'always') === 'always'
    const now = Date.now()
    const expiry = assertionExpiry(profile)
    let ttl = expiry === undefined ? DEFAULT_REPLAY_TTL_MS : Math.max(expiry - now, 0) + REPLAY_SKEW_MS
    if (!bound) {
      // Without request binding the replay record is the only single-use control, so it
      // must outlive the assertion: refuse assertions with no (or too distant) expiry.
      if (expiry === undefined) {
        throw new SamlResponseInvalidError('the assertion has no NotOnOrAfter to bound its single use')
      }
      if (ttl > MAX_REPLAY_TTL_MS) {
        throw new SamlResponseInvalidError('the assertion is valid for too long to enforce single use')
      }
    }
    ttl = Math.min(ttl, MAX_REPLAY_TTL_MS)
    const key = assertionKey(profile)
    if (key) {
      const first = await this.replay.consume(`${provider.name}:${key}`, ttl)
      if (!first) throw new SamlResponseInvalidError('the assertion was already used')
    } else if (!bound) {
      throw new SamlResponseInvalidError('the assertion has no identifier to enforce single use')
    }
    return this.auth.socialLogin(email, {
      emailVerified: true,
      via: { method: 'saml', provider: provider.name },
      ...(provider.mfa ? { mfa: provider.mfa } : {}),
    })
  }

  /** Whether this provider has single logout (`logoutUrl`). */
  hasSingleLogout(name: string): boolean {
    return this.lookup(name).provider.logoutUrl !== undefined
  }

  /**
   * SP-initiated single logout: the IdP URL to send the browser to, carrying a
   * LogoutRequest for `email` (NameID format emailAddress — the identity this
   * package logs in by). End the local session first; the IdP answers at the
   * SLO endpoint with a LogoutResponse.
   */
  async logoutUrl(name: string, email: string, relayState = ''): Promise<string> {
    const { provider, client } = this.lookup(name)
    if (!provider.logoutUrl || !client.getLogoutUrlAsync) throw new SamlSingleLogoutUnavailableError(name)
    return client.getLogoutUrlAsync({ nameID: email, nameIDFormat: EMAIL_NAMEID_FORMAT }, relayState, {})
  }

  /**
   * The SLO endpoint. A LogoutRequest from the IdP (HTTP-Redirect: `query` plus
   * the raw `originalQuery` its signature covers; HTTP-POST: `body`) ends every
   * session and refresh token of the account it names — the IdP signed the
   * person out everywhere — and returns the LogoutResponse URL to send the
   * browser back to. A LogoutResponse (to this app's own request) is validated
   * and returns no redirect. Anything unsigned, malformed, from another issuer
   * or naming an email outside `allowedEmailDomains` is
   * {@link SamlResponseInvalidError}.
   */
  async singleLogout(
    name: string,
    input: { query?: Record<string, string>; originalQuery?: string; body?: Record<string, string> },
  ): Promise<{ kind: 'request'; redirect: string; userId: string | undefined } | { kind: 'response' }> {
    const { provider, client } = this.lookup(name)
    if (!provider.logoutUrl) throw new SamlSingleLogoutUnavailableError(name)
    const query = input.query ?? {}
    const body = input.body ?? {}
    const algorithms = this.algorithms.get(provider.name)!
    let result: { profile: SamlProfile | null; loggedOut: boolean }
    let isRequest: boolean
    try {
      if (typeof body['SAMLRequest'] === 'string' && client.validatePostRequestAsync) {
        isRequest = true
        assertSamlResponseAlgorithms(body['SAMLRequest'], algorithms)
        result = await client.validatePostRequestAsync(body)
      } else if (typeof body['SAMLResponse'] === 'string') {
        isRequest = false
        assertSamlResponseAlgorithms(body['SAMLResponse'], algorithms)
        result = await client.validatePostResponseAsync(body)
      } else if (
        (typeof query['SAMLRequest'] === 'string' || typeof query['SAMLResponse'] === 'string') &&
        client.validateRedirectAsync
      ) {
        // HTTP-Redirect: the signature is over the query string, so it must be signed.
        if (typeof query['Signature'] !== 'string' || typeof query['SigAlg'] !== 'string') {
          throw new SamlResponseInvalidError('the logout message is not signed')
        }
        if (!algorithms.signatureAlgorithms.has(query['SigAlg'])) {
          throw new SamlResponseInvalidError('the logout message is signed with an algorithm that is not allowed')
        }
        isRequest = typeof query['SAMLRequest'] === 'string'
        result = await client.validateRedirectAsync(query, input.originalQuery ?? '')
      } else {
        throw new SamlResponseInvalidError('no SAMLRequest or SAMLResponse')
      }
    } catch (error) {
      if (error instanceof SamlResponseInvalidError) throw error
      throw new SamlResponseInvalidError('the logout message could not be validated')
    }
    if (!isRequest) {
      if (!result.loggedOut) throw new SamlResponseInvalidError('the IdP did not confirm the logout')
      return { kind: 'response' }
    }
    const profile = result.profile
    if (!profile || !client.getLogoutResponseUrlAsync) throw new SamlResponseInvalidError('the logout request names no one')
    let userId: string | undefined
    const email = typeof profile.nameID === 'string' && profile.nameID.includes('@') ? profile.nameID : undefined
    if (email) {
      const allowed = this.allowedDomains.get(provider.name)
      const domain = emailDomain(email)
      if (allowed && (!domain || !allowed.has(domain))) {
        throw new SamlResponseInvalidError('the identity provider is not trusted for this email domain')
      }
      userId = await this.auth.revokeAllTokensForEmail(email)
    }
    // A NameID that is not an email names no account here: nothing to end, and
    // the IdP still gets its answer so its own logout completes.
    const relayState = query['RelayState'] ?? body['RelayState'] ?? ''
    const redirect = await client.getLogoutResponseUrlAsync(profile, relayState, {}, true)
    return { kind: 'request', redirect, userId }
  }

  /** SP metadata XML (hand this to the IdP admin to register the SP). */
  metadata(name: string): string {
    return this.lookup(name).client.generateServiceProviderMetadata(null, null)
  }
}

/**
 * SP metadata XML from the SP side alone — entity id and ACS URL — to hand to
 * a customer's IdP admin BEFORE their IdP (and its certificate) is configured.
 * Declares that assertions must be signed.
 */
export function samlSpMetadata(sp: { issuer: string; callbackUrl: string; identifierFormat?: string }): string {
  if (typeof sp?.issuer !== 'string' || sp.issuer === '' || typeof sp.callbackUrl !== 'string' || sp.callbackUrl === '') {
    throw new SamlProviderConfigError('samlSpMetadata needs `issuer` and `callbackUrl`')
  }
  return generateServiceProviderMetadata({
    issuer: sp.issuer,
    callbackUrl: sp.callbackUrl,
    wantAssertionsSigned: true,
    ...(sp.identifierFormat !== undefined ? { identifierFormat: sp.identifierFormat } : {}),
  })
}

/** In-process request-id cache shared by every per-tenant {@link Saml} instance (entries expire after `ttlMs`). */
class SharedRequestIdCache implements SamlCacheProvider {
  private readonly items = new Map<string, { value: string; until: number }>()
  constructor(private readonly ttlMs = 60 * 60_000) {}
  private sweep(): void {
    const now = Date.now()
    for (const [k, v] of this.items) if (v.until <= now) this.items.delete(k)
  }
  async saveAsync(key: string, value: string): Promise<unknown> {
    this.sweep()
    if (this.items.has(key)) return null
    this.items.set(key, { value, until: Date.now() + this.ttlMs })
    return { value, createdAt: Date.now() }
  }
  async getAsync(key: string): Promise<string | null> {
    this.sweep()
    return this.items.get(key)?.value ?? null
  }
  async removeAsync(key: string | null): Promise<string | null> {
    if (key === null) return null
    const value = this.items.get(key)?.value ?? null
    this.items.delete(key)
    return value
  }
}

/** The SAML service, when providers are a fixed list. With per-tenant providers use {@link SAML_SERVICES}. */
export const SAML_SSO = createToken<Saml>('auth.saml')

/** The SAML service for the current request's tenant — works for fixed and per-tenant providers alike. */
export interface SamlServices {
  current(): Promise<Saml>
  /** Forget a tenant's cached providers (after its SSO settings changed), or every tenant's. */
  invalidate(tenantId?: string): void
}
export const SAML_SERVICES = createToken<SamlServices>('auth.saml.services')

export interface SamlPluginOptions extends SamlOptions {
  /**
   * The IdPs: a list, or `({ tenantId }) => providers` for SSO configured per
   * tenant (each firm's own IdP, read from your database).
   */
  providers: ProvidersSource<SamlProvider>
  /** How long a tenant's providers are reused, ms. Default 60 s. Only for per-tenant providers. */
  providersTtlMs?: number
  /** More of the request in the per-tenant cache key — the host (a firm on its own domain), a settings version. */
  providersKey?: () => string | undefined
}

/**
 * Registers the {@link Saml} service (tokens {@link SAML_SERVICES}, and
 * {@link SAML_SSO} for a fixed list). Adapter-agnostic — the Fastify, Express
 * and Hono adapters all parse the `application/x-www-form-urlencoded` ACS POST.
 * Register it after `authPlugin`.
 */
export function samlPlugin(options: SamlPluginOptions) {
  const { providers, providersTtlMs, providersKey, ...rest } = options
  return definePlugin({
    name: 'basalt:auth:saml',
    register({ container }) {
      if (typeof providers !== 'function') {
        container.singleton(SAML_SSO, (c) => new Saml(c.get(AUTH), providers, rest))
        container.singleton(SAML_SERVICES, (c) => ({ current: async () => c.get(SAML_SSO), invalidate: () => {} }))
        return
      }
      container.singleton(SAML_SSO, () => {
        throw new SamlProviderConfigError('providers are per tenant: use `await container.get(SAML_SERVICES).current()`')
      })
      container.singleton(SAML_SERVICES, (c) => {
        // Shared by every tenant's instance, so a rebuilt one still knows the
        // requests in flight and the assertions already consumed.
        const shared: SamlOptions = {
          ...rest,
          cacheProvider: rest.cacheProvider ?? new SharedRequestIdCache(),
          assertionReplayCache: rest.assertionReplayCache ?? new MemoryAssertionReplayCache(),
        }
        return new PerTenant<Saml>(
          async (tenantId) => new Saml(c.get(AUTH), await providers({ tenantId }), shared),
          { ...(providersTtlMs !== undefined ? { ttlMs: providersTtlMs } : {}), ...(providersKey ? { key: providersKey } : {}) },
        )
      })
    },
  })
}

export interface SamlRoutesOptions {
  /**
   * When set, the ACS redirects the browser here after login; how the result
   * travels is `delivery`. A path (`/after-login`) stays on the host the IdP
   * posted to — the tenant's own domain when its provider's `callbackUrl` is.
   * Omitted → JSON `{ user, accessToken, refreshToken }`.
   */
  successRedirect?: string
  /**
   * `'fragment'` (default): `#access_token=…&refresh_token=…`. `'code'`: a
   * single-use, browser-bound `#login_code=…` the page exchanges at
   * `POST /auth/login/redeem` (from `authRoutes`) — no token in any URL.
   */
  delivery?: LoginDelivery
  /**
   * Where to send the browser when the account has MFA: the ACS cannot take a
   * code, so it redirects here with `#mfa_challenge=…`; the page asks for the
   * code and posts both to `POST /auth/login/mfa` (from `authRoutes`).
   * Omitted → 401 `AUTH_MFA_REQUIRED` with `details.challenge`.
   */
  mfaRedirect?: string
  /**
   * Where to send the browser when the ACS refuses the login for a reason it
   * can act on (a 4xx: a rejected or replayed assertion, an expired binding, a
   * refused account): the IdP posted the browser here, so it gets a 302 instead
   * of a JSON error, with the code in the fragment (`#error=AUTH_SAML_…`; a
   * target that already has a fragment, like `/#/sso`, gets `?error=…`
   * appended to it). A path stays on the host the IdP posted to. A 5xx still
   * answers JSON, so it is logged. Omitted → JSON errors.
   */
  errorRedirect?: string
  /**
   * Sees every 4xx failure of the ACS in the request's context (the app's own
   * trail), and may return the code the browser gets in `errorRedirect`'s
   * `error=` — see `FederatedFailureHook` in `@basaltkit/auth`.
   */
  onFailure?: FederatedFailureHook
  /**
   * The HttpOnly cookie binding a login to the browser that started it (see
   * {@link SamlOptions.bindToBrowser}). The IdP returns with a cross-site POST,
   * so the cookie is `SameSite=None`, which browsers only keep with `Secure`:
   * `secure` defaults to true unless `NODE_ENV` is explicitly `development` or
   * `test`, and a secure cookie is named `__Host-basalt_saml`. Browsers treat
   * `http://localhost` as secure, so `secure: true` also works there; a
   * non-secure cookie carries no `SameSite` attribute and relies on the
   * browser's default.
   */
  bindingCookie?: { secure?: boolean; maxAgeSeconds?: number }
  /**
   * `meta.rateLimit` on the login and ACS routes (enforced by the http
   * `securityPlugin`'s rate limiter). Default 10 requests per minute per ip and
   * route. `false` removes it.
   */
  rateLimit?: { limit: number; windowMs: number } | false
  /**
   * Where the browser lands once single logout is over: after the IdP's
   * LogoutResponse to this app's request (`POST /auth/saml/:provider/logout`).
   * A path or an absolute URL. Without it that leg answers 204.
   */
  logoutRedirect?: string
}

/** A `fetch` that asked for JSON (and not a browser navigation, which accepts text/html first). */
const wantsJson = (accept: unknown): boolean => {
  if (typeof accept !== 'string') return false
  const types = accept.toLowerCase().split(',').map((part) => part.split(';')[0]!.trim())
  return types.includes('application/json') && !types.includes('text/html')
}

/** SAML caps RelayState at 80 bytes; allow headroom for IdP-initiated targets. */
const MAX_RELAY_STATE = 1024

const readCookie = (header: unknown, name: string): string | undefined => {
  if (typeof header !== 'string') return undefined
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key === name && rest.length > 0) {
      try {
        return decodeURIComponent(rest.join('='))
      } catch {
        return undefined
      }
    }
  }
  return undefined
}

/**
 * Ready-made SAML routes:
 *  - `GET  /auth/saml/:provider/login`    → 302 to the IdP.
 *  - `POST /auth/saml/:provider/acs`      → validate the assertion and log in.
 *  - `GET  /auth/saml/:provider/metadata` → SP metadata XML.
 *
 * With single logout on a provider (`logoutUrl`):
 *  - `POST /auth/saml/:provider/logout` → signed-in: ends every session of the
 *    account here, then 302 to the IdP with a LogoutRequest — or, for a request
 *    that accepts `application/json` (a SPA calling it with `fetch`, which
 *    cannot follow a cross-origin 302), 200 `{ url }` for the page to open.
 *  - `GET|POST /auth/saml/:provider/slo` → the IdP's LogoutRequest (ends every
 *    session of the account it names, 302 back with the LogoutResponse) or its
 *    LogoutResponse to ours (302 to `logoutRedirect`, or 204).
 */
export function samlRoutes(options: SamlRoutesOptions = {}): BasaltRoute[] {
  const saml = () => (ctx().container as Container).get(SAML_SERVICES).current()
  const secure = options.bindingCookie?.secure ?? isProductionEnvironment()
  const cookieName = secure ? '__Host-basalt_saml' : 'basalt_saml'
  const maxAge = options.bindingCookie?.maxAgeSeconds ?? 15 * 60
  const cookie = (value: string, age: number): string =>
    `${cookieName}=${encodeURIComponent(value)}; Path=/; HttpOnly; Max-Age=${age}${secure ? '; SameSite=None; Secure' : ''}`
  const limit = options.rateLimit === false ? {} : { rateLimit: options.rateLimit ?? { limit: 10, windowMs: 60_000 } }
  return [
    route({
      method: 'GET',
      url: '/auth/saml/:provider/login',
      meta: { ...limit },
      params: z.object({ provider: z.string() }),
      query: z.object({ RelayState: z.string().max(MAX_RELAY_STATE).optional() }),
      async handler({ params, query, reply }) {
        const service = await saml()
        if (!service.bindsToBrowser) {
          const url = await service.loginUrl(params.provider, query.RelayState ?? '')
          return reply.code(302).header('location', url).send()
        }
        // Bound login: the RelayState slot carries the binding hash.
        const { url, binding } = await service.authorize(params.provider)
        return reply.code(302).header('set-cookie', cookie(binding, maxAge)).header('location', url).send()
      },
    }),
    route({
      method: 'POST',
      url: '/auth/saml/:provider/acs',
      meta: { ...limit },
      params: z.object({ provider: z.string() }),
      body: z.object({ SAMLResponse: z.string(), RelayState: z.string().max(MAX_RELAY_STATE).optional() }),
      async handler({ params, body, request, reply }) {
        const service = await saml()
        // Single-use: the binding cookie is cleared whatever the outcome.
        if (service.bindsToBrowser) reply.header('set-cookie', cookie('', 0))
        let result: Awaited<ReturnType<typeof service.consume>> | { mfaRedirect: string }
        try {
          result = await federatedLogin(options.mfaRedirect, () =>
            service.consume(
              params.provider,
              { SAMLResponse: body.SAMLResponse, ...(body.RelayState ? { RelayState: body.RelayState } : {}) },
              { binding: readCookie(request.headers.cookie, cookieName) },
            ),
          )
        } catch (err) {
          const location = await handleFederatedFailure(options, err, { request, provider: params.provider })
          return reply.code(302).header('location', location).send()
        }
        if ('mfaRedirect' in result) return reply.code(302).header('location', result.mfaRedirect).send()
        const { user, tokens } = result
        if (options.successRedirect) {
          const delivered = await deliverLogin(result, {
            successRedirect: options.successRedirect,
            delivery: options.delivery,
            base: undefined,
            secure,
          })
          if (delivered.cookie) reply.header('set-cookie', delivered.cookie)
          return reply.code(302).header('location', delivered.location).send()
        }
        return { user, ...tokens }
      },
    }),
    route({
      method: 'GET',
      url: '/auth/saml/:provider/metadata',
      params: z.object({ provider: z.string() }),
      async handler({ params, reply }) {
        return reply.code(200).header('content-type', 'application/xml').send((await saml()).metadata(params.provider))
      },
    }),
    route({
      method: 'POST',
      url: '/auth/saml/:provider/logout',
      meta: { auth: true, ...limit },
      params: z.object({ provider: z.string() }),
      async handler({ params, request, reply }) {
        const service = await saml()
        if (!service.hasSingleLogout(params.provider)) throw new SamlSingleLogoutUnavailableError(params.provider)
        const user = ctx().user as { id: string; email?: unknown } | undefined
        if (!user || typeof user.email !== 'string') throw new SamlResponseInvalidError('the signed-in account has no email')
        const auth = (ctx().container as Container).get(AUTH)
        const url = await service.logoutUrl(params.provider, user.email)
        // Local first: whatever the IdP does next, this app has signed the person out.
        await auth.revokeAllTokens(user.id)
        const expired = auth.expiredSessionCookieHeader()
        if (expired) reply.header('set-cookie', expired)
        if (wantsJson(request.headers['accept'])) return { url }
        return reply.code(302).header('location', url).send()
      },
    }),
    ...(['GET', 'POST'] as const).map((method) =>
      route({
        method,
        url: '/auth/saml/:provider/slo',
        meta: { ...limit },
        params: z.object({ provider: z.string() }),
        ...(method === 'GET'
          ? { query: z.record(z.string(), z.string()) }
          : { body: z.record(z.string(), z.string()) }),
        async handler({ params, query, body, request, reply }) {
          const service = await saml()
          const raw = String(request.url)
          const at = raw.indexOf('?')
          const outcome = await service.singleLogout(params.provider, {
            ...(method === 'GET'
              ? { query: query as Record<string, string>, originalQuery: at === -1 ? '' : raw.slice(at + 1) }
              : { body: body as Record<string, string> }),
          })
          if (outcome.kind === 'request') {
            const expired = (ctx().container as Container).get(AUTH).expiredSessionCookieHeader()
            if (expired) reply.header('set-cookie', expired)
            return reply.code(302).header('location', outcome.redirect).send()
          }
          if (options.logoutRedirect) return reply.code(302).header('location', options.logoutRedirect).send()
          return reply.code(204).send()
        },
      }),
    ),
  ]
}
