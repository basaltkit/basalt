// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import type { EnvironmentInfo } from '@basaltkit/deploy/protocol'
import { setLocale } from '../src/client/i18n.js'
import { environmentCard } from '../src/client/view-server.js'

const ENV: EnvironmentInfo = {
  deployVersion: '0.13.6',
  node: { version: 'v24.18.0', execPath: '/home/ubuntu/.nvm/versions/node/v24.18.0/bin/node', source: 'nvm', user: 'ubuntu', engines: '>=24' },
  packageManager: { name: 'pnpm', version: '11.8.0' },
  os: { name: 'Ubuntu 24.04.1 LTS', kernel: 'Linux 6.8.0-49-generic x86_64' },
  addresses: ['10.0.0.5', '203.0.113.7'],
  domain: { name: 'mukanda.aipro.ao', resolvesTo: ['203.0.113.7'] },
  docker: { version: '27.3.1', rootless: false, compose: '2.29.7', userInGroup: true },
  proxy: { kind: 'apache', version: '2.4.58' },
  zeroDowntime: { activeColour: 'blue', currentSocket: true, proxyOnSocket: true },
  tls: { validTo: '2027-01-01T00:00:00.000Z', daysLeft: 30, trusted: true, names: ['mukanda.aipro.ao'] },
}

afterEach(() => setLocale('en'))

describe('the Environment card (deploy 0.13.6)', () => {
  it('Node with where it comes from, the tools, the addresses, zero-downtime and the certificate', () => {
    setLocale('en')
    const card = environmentCard(ENV)
    const text = card.textContent ?? ''
    expect(card.querySelector('h3')?.textContent).toBe('Environment')
    expect(text).toContain('v24.18.0 — nvm, user ubuntu')
    expect(text).toContain('/home/ubuntu/.nvm/versions/node/v24.18.0/bin/node')
    expect(text).toContain('engines.node >=24')
    expect(text).toContain('27.3.1 · compose 2.29.7')
    expect(text).toContain('apache 2.4.58')
    expect(text).toContain('mukanda.aipro.ao resolves to')
    expect(text).toContain('this server')
    expect(text).toContain('serving blue; proxy on the socket')
    expect(text).toContain('valid until 2027-01-01 (30 days)')
    expect(text).toContain('0.13.6')
    expect(text).toContain('The public IP is not looked up')
  })

  it('says what is wrong in words, not only colour', () => {
    setLocale('en')
    const text = environmentCard({
      ...ENV,
      domain: { name: 'mukanda.aipro.ao', resolvesTo: ['104.21.0.1'] },
      docker: { version: '27.3.1', rootless: false, userInGroup: false },
      zeroDowntime: { activeColour: 'green', currentSocket: true, proxyOnSocket: false },
      tls: { ...ENV.tls!, trusted: false },
    }).textContent ?? ''
    expect(text).toContain('not an address of this server')
    expect(text).toContain('user not in the docker group')
    expect(text).toContain('proxy on the TCP port')
    expect(text).toContain('not trusted by browsers')
  })

  it('in Portuguese', () => {
    setLocale('pt')
    const text = environmentCard(ENV).textContent ?? ''
    expect(text).toContain('Ambiente')
    expect(text).toContain('v24.18.0 — nvm, utilizador ubuntu')
    expect(text).toContain('a servir blue; proxy no socket')
  })

  it('what the server says is text, never markup', () => {
    setLocale('en')
    const card = environmentCard({ ...ENV, node: { ...ENV.node, execPath: '/opt/<img src=x onerror=alert(1)>/node' } })
    expect(card.querySelector('img')).toBeNull()
    expect(card.textContent).toContain('<img src=x onerror=alert(1)>')
  })

  it('no Node on PATH is said plainly', () => {
    setLocale('en')
    expect(environmentCard({ ...ENV, node: { version: 'not on PATH', execPath: '', source: 'other', user: 'ubuntu' } }).textContent).toContain('not on PATH')
  })
})
