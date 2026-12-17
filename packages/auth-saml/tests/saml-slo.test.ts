import { createSign, generateKeyPairSync, randomUUID } from 'node:crypto'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { AUTH, MemoryUserSource, authPlugin } from '@basaltkit/auth'
import { signSamlPost } from '@node-saml/node-saml/lib/saml-post-signing.js'
import { availableAdapters, boot, fastHasher, type Harness } from './helpers/adapters.js'
import { Saml, SamlProviderConfigError, samlClientConfig, samlPlugin, samlRoutes, type SamlProvider } from '../src/index.js'

/** SAML single logout, with the real node-saml verifying real signatures, on every adapter. */

const pair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), cert: publicKey.export({ type: 'spki', format: 'pem' }).toString() }
}
const IDP = pair()
const SP_KEYS = pair()
const SP = 'https://sp.example'
const IDP_ISSUER = 'https://idp.acme.example'
const RSA_SHA256 = 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256'

const acme: SamlProvider = {
  name: 'acme',
  entryPoint: 'https://idp.acme.example/sso',
  idpCert: IDP.cert,
  idpIssuer: IDP_ISSUER,
  issuer: SP,
  callbackUrl: `${SP}/auth/saml/acme/acs`,
  logoutUrl: 'https://idp.acme.example/slo',
  logoutCallbackUrl: `${SP}/auth/saml/acme/slo`,
  privateKey: SP_KEYS.key,
  allowedEmailDomains: ['acme.com'],
}

function logoutRequestXml(email: string, issuer = IDP_ISSUER): string {
  const now = new Date()
  return (
    `<samlp:LogoutRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ` +
    `ID="_${randomUUID()}" Version="2.0" IssueInstant="${now.toISOString()}" Destination="${acme.logoutCallbackUrl}" ` +
    `NotOnOrAfter="${new Date(now.getTime() + 5 * 60_000).toISOString()}">` +
    `<saml:Issuer>${issuer}</saml:Issuer>` +
    `<saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${email}</saml:NameID>` +
    `</samlp:LogoutRequest>`
  )
}

/** HTTP-POST binding: the XML itself is signed. */
const postRequest = (email: string, key = IDP.key) =>
  Buffer.from(
    signSamlPost(logoutRequestXml(email), '/*[local-name(.)="LogoutRequest"]', { privateKey: key, signatureAlgorithm: 'sha256', digestAlgorithm: 'sha256' }),
  ).toString('base64')

/** HTTP-Redirect binding: the signature covers the query string. */
function redirectQuery(email: string, options: { sign?: boolean; key?: string } = {}): string {
  const request = encodeURIComponent(deflateRawSync(logoutRequestXml(email)).toString('base64'))
  let query = `SAMLRequest=${request}&RelayState=r1`
  if (options.sign === false) return query
  query += `&SigAlg=${encodeURIComponent(RSA_SHA256)}`
  const signature = createSign('RSA-SHA256').update(query).sign(options.key ?? IDP.key, 'base64')
  return `${query}&Signature=${encodeURIComponent(signature)}`
}

describe.each(availableAdapters)('SAML single logout · %s', (adapter) => {
  let app: Harness | undefined
  afterEach(async () => {
    await app?.close()
    app = undefined
  })

  async function setup(routes: Parameters<typeof samlRoutes>[0] = {}) {
    const users = new MemoryUserSource()
    let auth: import('@basaltkit/auth').Auth | undefined
    const plugins = [
      authPlugin({ users, secret: 'x'.repeat(32), hasher: fastHasher }),
      samlPlugin({ providers: [acme] }),
      {
        name: 'grab-auth',
        boot({ container }: { container: { get(t: unknown): unknown } }) {
          auth = container.get(AUTH) as never
        },
      },
    ]
    app = await boot(adapter, plugins as never, samlRoutes({ bindingCookie: { secure: true }, ...routes }))
    await auth!.register('ana@acme.com', 'correct horse battery', { emailVerified: true })
    const session = await auth!.login('ana@acme.com', 'correct horse battery')
    if (!('tokens' in session)) throw new Error('no tokens')
    return { auth: auth!, tokens: session.tokens }
  }

  it('an IdP LogoutRequest (POST binding) ends every session of the account and answers with a LogoutResponse', async () => {
    const { auth, tokens } = await setup()
    const res = await app!.call({ method: 'POST', url: '/auth/saml/acme/slo', payload: { SAMLRequest: postRequest('ana@acme.com'), RelayState: 'r1' } })
    expect(res.status).toBe(302)
    const location = new URL(String(res.headers['location']))
    expect(location.origin + location.pathname).toBe(acme.logoutUrl)
    const response = inflateRawSync(Buffer.from(location.searchParams.get('SAMLResponse')!, 'base64')).toString()
    expect(response).toContain('LogoutResponse')
    expect(response).toContain('urn:oasis:names:tc:SAML:2.0:status:Success')
    expect(location.searchParams.get('Signature')).toBeTruthy()
    await expect(auth.refresh(tokens.refreshToken)).rejects.toBeTruthy()
  })

  it('a LogoutRequest signed by another key, or for a domain this IdP is not trusted for, is refused', async () => {
    const { auth, tokens } = await setup()
    const forged = await app!.call({ method: 'POST', url: '/auth/saml/acme/slo', payload: { SAMLRequest: postRequest('ana@acme.com', SP_KEYS.key) } })
    expect(forged.status).toBe(400)
    expect(forged.body.error.code).toBe('AUTH_SAML_RESPONSE_INVALID')
    const foreign = await app!.call({ method: 'POST', url: '/auth/saml/acme/slo', payload: { SAMLRequest: postRequest('bob@globex.com') } })
    expect(foreign.status).toBe(400)
    await expect(auth.refresh(tokens.refreshToken)).resolves.toBeTruthy()
  })

  it('Redirect binding: signed is honoured; unsigned or wrongly signed is refused', async () => {
    const { auth, tokens } = await setup()
    const unsigned = await app!.call({ method: 'GET', url: `/auth/saml/acme/slo?${redirectQuery('ana@acme.com', { sign: false })}` })
    expect(unsigned.status).toBe(400)
    const wrong = await app!.call({ method: 'GET', url: `/auth/saml/acme/slo?${redirectQuery('ana@acme.com', { key: SP_KEYS.key })}` })
    expect(wrong.status).toBe(400)
    await expect(auth.refresh(tokens.refreshToken)).resolves.toBeTruthy()
    const signed = await app!.call({ method: 'GET', url: `/auth/saml/acme/slo?${redirectQuery('ana@acme.com')}` })
    expect(signed.status).toBe(302)
    expect(String(signed.headers['location'])).toContain('SAMLResponse=')
    await expect(auth.refresh(tokens.refreshToken)).rejects.toBeTruthy()
  })

  it('SP-initiated: POST /auth/saml/:provider/logout ends the sessions here, then 302 to the IdP with a signed LogoutRequest', async () => {
    const { auth, tokens } = await setup()
    const anonymous = await app!.call({ method: 'POST', url: '/auth/saml/acme/logout' })
    expect(anonymous.status).toBe(401)
    const res = await app!.call({ method: 'POST', url: '/auth/saml/acme/logout', headers: { authorization: `Bearer ${tokens.accessToken}` } })
    expect(res.status).toBe(302)
    const location = new URL(String(res.headers['location']))
    expect(location.origin + location.pathname).toBe(acme.logoutUrl)
    const request = inflateRawSync(Buffer.from(location.searchParams.get('SAMLRequest')!, 'base64')).toString()
    expect(request).toContain('LogoutRequest')
    expect(request).toContain('ana@acme.com')
    expect(location.searchParams.get('Signature')).toBeTruthy()
    await expect(auth.refresh(tokens.refreshToken)).rejects.toBeTruthy()
  })

  it('a fetch that accepts JSON gets 200 { url } instead of a 302 it could not follow (LexFirma E26); a navigation still gets the 302', async () => {
    const { auth, tokens } = await setup()
    const res = await app!.call({
      method: 'POST',
      url: '/auth/saml/acme/logout',
      headers: { authorization: `Bearer ${tokens.accessToken}`, accept: 'application/json' },
    })
    expect(res.status).toBe(200)
    const location = new URL(String(res.body.url))
    expect(location.origin + location.pathname).toBe(acme.logoutUrl)
    expect(location.searchParams.get('SAMLRequest')).toBeTruthy()
    await expect(auth.refresh(tokens.refreshToken)).rejects.toBeTruthy()

    const { tokens: again } = await setup()
    const navigation = await app!.call({
      method: 'POST',
      url: '/auth/saml/acme/logout',
      headers: { authorization: `Bearer ${again.accessToken}`, accept: 'text/html,application/xhtml+xml,application/json;q=0.9' },
    })
    expect(navigation.status).toBe(302)
  })

  it('errorRedirect: a refused assertion sends the browser back to the app with the code in the fragment (LexFirma E27)', async () => {
    await setup()
    const json = await app!.call({ method: 'POST', url: '/auth/saml/acme/acs', payload: { SAMLResponse: 'bm90IHhtbA==' } })
    expect(json.status).toBeGreaterThanOrEqual(400)
    expect(json.status).toBeLessThan(500)
    const code = json.body.error.code as string

    await app!.close()
    await setup({ errorRedirect: '/#/sso' })
    const res = await app!.call({ method: 'POST', url: '/auth/saml/acme/acs', payload: { SAMLResponse: 'bm90IHhtbA==' } })
    expect(res.status).toBe(302)
    expect(res.headers['location']).toBe(`/#/sso?error=${code}`)
  })

  it('onFailure: sees the refused assertion with its provider, and names the code the browser gets', async () => {
    const seen: string[] = []
    await setup({
      errorRedirect: '/#/sso',
      onFailure: (err, { provider }) => {
        seen.push(`${provider}:${err.code}`)
        return 'SSO_RESPOSTA_INVALIDA'
      },
    })
    const res = await app!.call({ method: 'POST', url: '/auth/saml/acme/acs', payload: { SAMLResponse: 'bm90IHhtbA==' } })
    expect(res.status).toBe(302)
    expect(res.headers['location']).toBe('/#/sso?error=SSO_RESPOSTA_INVALIDA')
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatch(/^acme:AUTH_SAML_/)
  })
})

describe('SAML single logout · configuration', () => {
  it('logoutUrl needs logoutCallbackUrl', () => {
    const { logoutCallbackUrl: _drop, ...broken } = acme
    expect(() => samlClientConfig(broken)).toThrow(SamlProviderConfigError)
  })

  it('a provider without logoutUrl has no SLO (404 AUTH_SAML_SLO_UNAVAILABLE)', async () => {
    const { logoutUrl: _a, logoutCallbackUrl: _b, privateKey: _c, ...plain } = acme
    const saml = new Saml({ socialLogin: async () => { throw new Error('unused') } } as never, [plain])
    expect(saml.hasSingleLogout('acme')).toBe(false)
    await expect(saml.singleLogout('acme', { body: { SAMLRequest: 'x' } })).rejects.toMatchObject({ status: 404, code: 'AUTH_SAML_SLO_UNAVAILABLE' })
  })
})
