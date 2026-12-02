import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { environmentLine, nodeSource, parseGetent, parseOsRelease, versionIn } from '../src/environment.js'
import type { EnvironmentInfo, MetricsResult } from '../src/protocol.js'
import { ok } from './fake-host.js'
import { GOOD_ENV, server } from './acme-server.js'
import { ACME_CONFIG, ofType, runJson } from './json-helpers.js'

let dir: string
const CONFIG = '--config=deploy.config.mjs'
const COMPLETE_ENV = `${GOOD_ENV}SUPPORT_EMAIL=help@example.com\n`

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'basalt-deploy-environment-'))
  await writeFile(join(dir, 'deploy.config.mjs'), ACME_CONFIG)
})
afterAll(async () => { await rm(dir, { recursive: true, force: true }) })

describe('reading the environment', () => {
  it('where a Node comes from, by its path', () => {
    expect(nodeSource('/home/ubuntu/.nvm/versions/node/v24.18.0/bin/node')).toBe('nvm')
    expect(nodeSource('/usr/bin/node')).toBe('system')
    expect(nodeSource('/usr/local/bin/node')).toBe('system')
    expect(nodeSource('/home/deploy/.volta/tools/image/node/24.1.0/bin/node')).toBe('volta')
    expect(nodeSource('/home/deploy/.asdf/installs/nodejs/24.1.0/bin/node')).toBe('asdf')
    expect(nodeSource('/srv/tools/node')).toBe('other')
  })

  it('os-release, getent and versions in --version outputs', () => {
    expect(parseOsRelease('NAME="Ubuntu"\nPRETTY_NAME="Ubuntu 24.04.1 LTS"\nID=ubuntu\n')).toBe('Ubuntu 24.04.1 LTS')
    expect(parseOsRelease(undefined)).toBeUndefined()
    expect(parseGetent('203.0.113.7     STREAM acme.example.com\n203.0.113.7     DGRAM\n2001:db8::7 STREAM\n')).toEqual(['203.0.113.7', '2001:db8::7'])
    expect(versionIn('Server version: Apache/2.4.58 (Ubuntu)\nServer built:   2024-10-02')).toBe('2.4.58')
    expect(versionIn('Docker version 27.3.1, build ce12230')).toBe('27.3.1')
  })

  it('one line for the terminal and plan', () => {
    const e: EnvironmentInfo = {
      deployVersion: '0.13.6',
      node: { version: 'v24.18.0', execPath: '/home/ubuntu/.nvm/versions/node/v24.18.0/bin/node', source: 'nvm', user: 'ubuntu' },
      packageManager: { name: 'pnpm', version: '11.8.0' },
      os: { name: 'Ubuntu 24.04.1 LTS' },
      addresses: [],
      domain: { name: 'acme.example.com', resolvesTo: [] },
      docker: { version: '27.3.1', rootless: false, compose: '2.29.7', userInGroup: true },
      proxy: { kind: 'apache', version: '2.4.58' },
    }
    expect(environmentLine({ ...e, node: { ...e.node, version: 'not on PATH', execPath: '' } })).toMatch(/^node: not on PATH · /)
    expect(environmentLine(e)).toBe('node v24.18.0 (nvm, ubuntu) · pnpm 11.8.0 · docker 27.3.1, compose 2.29.7 · apache 2.4.58 · Ubuntu 24.04.1 LTS')
  })
})

describe('basalt-deploy metrics: the environment block', () => {
  const comNvm = (host: ReturnType<typeof server>['host'], pm2Node: string) => {
    host.env['USER'] = 'ubuntu'
    host.put('/etc/os-release', 'PRETTY_NAME="Ubuntu 24.04.1 LTS"\n')
    host.handlers.unshift(({ command, args }) => {
      if (command === 'node' && args[0] === '-p') return ok('v24.18.0 /home/ubuntu/.nvm/versions/node/v24.18.0/bin/node\n')
      if (command === 'uname') return ok('Linux 6.8.0-49-generic x86_64\n')
      if (command === 'hostname' && args[0] === '-I') return ok('10.0.0.5 203.0.113.7 \n')
      if (command === 'getent') return ok('203.0.113.7     STREAM acme.example.com\n')
      if (command === 'id') return ok('ubuntu adm sudo\n')
      if (command === 'apache2') return ok('Server version: Apache/2.4.58 (Ubuntu)\n')
      if (command === 'pm2' && args[0] === 'jlist') {
        return ok(JSON.stringify([
          { name: 'acme-api', pm2_env: { status: 'online', node_version: pm2Node, version: '5.4.2' } },
          { name: 'otherapp', pm2_env: { status: 'online', node_version: '18.0.0', version: '5.4.2' } },
        ]))
      }
      return undefined
    })
  }

  it('Node from nvm, the tools, the addresses and the certificate — in the same metrics result', async () => {
    const { host } = server({ dir, env: COMPLETE_ENV })
    comNvm(host, '24.18.0')
    const result = await runJson(['metrics', '--json', CONFIG], host, dir)
    expect(result.code).toBe(0)
    const data = ofType(result.events, 'result')[0]!.data as MetricsResult
    const e = data.environment!
    expect(e.node).toMatchObject({ version: 'v24.18.0', source: 'nvm', user: 'ubuntu', engines: '>=22.5.0' })
    expect(e.os).toEqual({ name: 'Ubuntu 24.04.1 LTS', kernel: 'Linux 6.8.0-49-generic x86_64' })
    expect(e.addresses).toEqual(['10.0.0.5', '203.0.113.7'])
    expect(e.domain).toEqual({ name: 'acme.example.com', resolvesTo: ['203.0.113.7'] })
    expect(e.proxy).toEqual({ kind: 'apache', version: '2.4.58' })
    // pm2: only this app's processes are listed, never the others on the server.
    expect(e.pm2).toEqual({ version: '5.4.2', processes: [{ name: 'acme-api', status: 'online', nodeVersion: 'v24.18.0' }] })
    expect(e.tls).toMatchObject({ trusted: true, validTo: '2027-01-01T00:00:00.000Z' })
    expect(e.deployVersion).toMatch(/^\d+\.\d+\.\d+/)
    expect(data.findings.filter((f) => f.id === 'environment')).toEqual([])
    expect(JSON.stringify(result.events)).toMatch(/environment: node v24\.18\.0 \(nvm, ubuntu\)/)
  })

  it('pm2 running the app with another Node than the deploy builds with: a warning, with the fix', async () => {
    const { host } = server({ dir, env: COMPLETE_ENV })
    comNvm(host, '20.11.1')
    const result = await runJson(['metrics', '--json', CONFIG], host, dir)
    const data = ofType(result.events, 'result')[0]!.data as MetricsResult
    const [f] = data.findings.filter((x) => x.id === 'environment')
    expect(f).toMatchObject({ level: 'warning' })
    expect(f!.message).toContain('pm2 runs acme-api with Node v20.11.1, but the deploy builds with v24.18.0')
    expect(f!.fix).toContain('pm2 delete')
  })

  it('still read-only, and no request to a third party (no public-IP lookup)', async () => {
    const { host } = server({ dir, env: COMPLETE_ENV })
    comNvm(host, '24.18.0')
    await runJson(['metrics', '--json', CONFIG], host, dir)
    expect(host.requests).toEqual([])
    expect(host.commands('curl')).toEqual([])
    expect(host.commands('git').filter((c) => /fetch|merge|reset|checkout/.test(c))).toEqual([])
  })
})
