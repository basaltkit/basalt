import { describe, expect, it } from 'vitest'
import { renderVhost } from '../src/apache.js'
import { apache, APACHE_SECURITY_HEADERS, validateConfig } from '../src/config.js'
import { buildInstallPlan, parseInstallPlan, PLAN_KIND } from '../src/install-plan.js'
import { acmeConfig, context, DIR, FakeHost } from './fake-host.js'

/**
 * BK-U19 · The managed Apache vhost served the web root with no security
 * headers: the sign-in page could be framed by another site. The API sent its
 * own, but they never reach the static files.
 */
describe('Apache security headers', () => {
  const ctxWith = (proxy: ReturnType<typeof apache>) => ({ ...context(new FakeHost()), config: acmeConfig({ proxy }) })

  it('sends the defaults for everything the site serves, without overriding the API', () => {
    const vhost = renderVhost(ctxWith(apache()), 3100)
    for (const [name, value] of Object.entries(APACHE_SECURITY_HEADERS)) {
      expect(vhost).toContain(`  Header setifempty ${name} "${value}"`)
    }
    expect(vhost).not.toContain('Content-Security-Policy')
    // inside the TLS vhost, not the port-80 redirect
    expect(vhost.indexOf('Header setifempty')).toBeGreaterThan(vhost.indexOf('<VirtualHost *:443>'))
  })

  it('proxy.headers adds (a CSP), overrides and drops (false)', () => {
    const vhost = renderVhost(
      ctxWith(apache({ headers: { 'Content-Security-Policy': "default-src 'self'", 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': false } })),
      3100,
    )
    expect(vhost).toContain(`Header setifempty Content-Security-Policy "default-src 'self'"`)
    expect(vhost).toContain('Header setifempty X-Frame-Options "SAMEORIGIN"')
    expect(vhost).not.toContain('X-Frame-Options "DENY"')
    expect(vhost).not.toContain('Referrer-Policy')
  })

  it('refuses a header that could leave its quotes or its line — in the config and again in root\'s plan', () => {
    for (const headers of [
      { 'X-A': 'x"\n  CustomLog "|/bin/sh" combined' },
      { 'X-A': 'a\\" b' },
      { 'Bad Name': 'x' },
      { 'X-A': '' },
    ]) {
      expect(() => validateConfig(acmeConfig({ proxy: apache({ headers } as never) }))).toThrow(/proxy\.headers/)
    }
    const plan = (headers: unknown) => JSON.stringify({
      kind: PLAN_KIND, version: 1, app: 'acme', domain: 'acme.example.com', tenants: 'none', dir: DIR, port: 3100,
      proxy: { kind: 'apache', managed: true, vhost: 'acme.conf', webRoot: 'web/dist', apiPrefix: '/api', headers },
      envFiles: [], docker: false, tool: '0.13.0',
    })
    expect(parseInstallPlan(plan({ 'X-Frame-Options': 'SAMEORIGIN' }), 'plan.json').proxy).toMatchObject({ headers: { 'X-Frame-Options': 'SAMEORIGIN' } })
    expect(() => parseInstallPlan(plan({ 'X-A': 'x"\nInclude /tmp/evil' }), 'plan.json')).toThrow(/proxy\.headers/)
  })

  it('the plan carries them to root', async () => {
    const host = new FakeHost().put(`${DIR}/.env`, 'PORT=3002\n', 0o600)
    const config = acmeConfig({ proxy: apache({ headers: { 'X-Frame-Options': 'SAMEORIGIN' } }) })
    const plan = await buildInstallPlan(context(host, config), '0.13.0')
    expect(plan.proxy).toMatchObject({ kind: 'apache', headers: { 'X-Frame-Options': 'SAMEORIGIN' } })
  })
})
