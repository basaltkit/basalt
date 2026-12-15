import { describe, expect, it } from 'vitest'
import { createApp, runWithContext } from '@basaltkit/core'
import { authPlugin, MemoryUserSource } from '@basaltkit/auth'
import {
  SAML_SERVICES,
  SAML_SSO,
  samlClientConfig,
  samlPlugin,
  samlSpMetadata,
  type SamlClient,
  type SamlProvider,
} from '../src/index.js'

/** LexFirma E12 · each firm's own IdP, the IdP issuer pinned, metadata before the IdP exists. */
const provider = (tenant: string): SamlProvider => ({
  name: 'firm',
  entryPoint: `https://idp.${tenant}.example/sso`,
  idpCert: 'CERT',
  issuer: `https://${tenant}.lex.example/saml`,
  callbackUrl: `https://${tenant}.lex.example/auth/saml/firm/acs`,
  idpIssuer: `https://sts.windows.net/${tenant}/`,
  allowedEmailDomains: [`${tenant}.ao`],
})

const STUB = Buffer.from('<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol"/>').toString('base64')

const client = (tenant: string): SamlClient => ({
  async getAuthorizeUrlAsync(relayState) {
    return `https://idp.${tenant}.example/sso?RelayState=${relayState}`
  },
  async validatePostResponseAsync() {
    return { profile: { nameID: `ana@${tenant}.ao`, email: `ana@${tenant}.ao` }, loggedOut: false }
  },
  generateServiceProviderMetadata: () => '<x/>',
})

describe('SAML per tenant', () => {
  it('passes the pinned IdP issuer and audience to the client', () => {
    expect(samlClientConfig(provider('acme'))).toMatchObject({ idpIssuer: 'https://sts.windows.net/acme/' })
    expect(samlClientConfig({ ...provider('acme'), audience: 'urn:lex' })['audience']).toBe('urn:lex')
    const { idpIssuer: _pinned, ...unpinned } = provider('acme')
    expect(samlClientConfig(unpinned)).not.toHaveProperty('idpIssuer')
  })

  it('writes SP metadata from the SP side alone', () => {
    const xml = samlSpMetadata({ issuer: 'https://acme.lex.example/saml', callbackUrl: 'https://acme.lex.example/auth/saml/firm/acs' })
    expect(xml).toContain('entityID="https://acme.lex.example/saml"')
    expect(xml).toContain('Location="https://acme.lex.example/auth/saml/firm/acs"')
    expect(xml).toContain('WantAssertionsSigned="true"')
    expect(() => samlSpMetadata({ issuer: '', callbackUrl: 'x' })).toThrow(/issuer/)
  })

  it('resolves each tenant its own IdP through SAML_SERVICES', async () => {
    const resolved: string[] = []
    const app = await createApp({
      plugins: [
        authPlugin({ users: new MemoryUserSource(), secret: 'x'.repeat(32) }),
        samlPlugin({
          bindToBrowser: false,
          createClient: (p) => client(new URL(p.entryPoint).hostname.split('.')[1]!),
          providers: ({ tenantId }) => {
            resolved.push(tenantId ?? '(apex)')
            return tenantId ? [provider(tenantId)] : []
          },
        }),
      ],
    }).boot()
    const services = app.container.get(SAML_SERVICES)
    const as = <T>(tenant: string, fn: () => Promise<T>) => runWithContext({ tenant: { id: tenant } } as never, fn)
    expect(await as('acme', async () => (await services.current()).loginUrl('firm', 'r'))).toContain('idp.acme.example')
    expect(await as('globex', async () => (await services.current()).loginUrl('firm', 'r'))).toContain('idp.globex.example')
    const login = await as('acme', async () => (await services.current()).consume('firm', { SAMLResponse: STUB }))
    expect(login.user.email).toBe('ana@acme.ao')
    await as('acme', () => services.current())
    expect(resolved).toEqual(['acme', 'globex'])
    expect(() => app.container.get(SAML_SSO)).toThrow(/per tenant/)
    await app.shutdown()
  })
})
