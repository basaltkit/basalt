/**
 * An app in a subfolder of a pnpm workspace (`apps/api`, lockfile at the
 * repository root), against a real git checkout. Before: the lockfile
 * pathspec was relative to the app's folder, so a root lockfile pnpm rewrote
 * was never put back and the next deploy stopped on its dirty check.
 */
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { lockfileFindings } from '../src/checks.js'
import { detectPackageManager, type DeployContext } from '../src/context.js'
import { nodeHost, type Output } from '../src/host.js'
import { settleLockfile } from '../src/pipeline.js'
import { acmeConfig } from './fake-host.js'

const LOCK = "lockfileVersion: '9.0'\n"
let root: string
let app: string
const lines: string[] = []
const say = (l: string) => void lines.push(l)
const output: Output = { step: say, info: say, ok: say, warn: say, error: say }
const host = nodeHost(output)
const git = (args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', '-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' })

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'basalt-deploy-workspace-'))
  app = join(root, 'apps', 'api')
  await mkdir(app, { recursive: true })
  await writeFile(join(root, 'pnpm-lock.yaml'), LOCK)
  await writeFile(join(root, 'pnpm-workspace.yaml'), "packages: ['apps/*']\n")
  await writeFile(join(app, 'package.json'), '{"name":"api"}\n')
  git(['init', '--quiet'])
  git(['add', '-A'])
  git(['commit', '--quiet', '-m', 'init'])
})
afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

const ctx = (): DeployContext => ({ config: acmeConfig(), dir: app, host, pm: 'pnpm', envPath: join(app, '.env'), stateDir: join(app, '.basalt') })

describe('an app in a workspace subfolder', () => {
  it('detects pnpm from the lockfile at the repository root', async () => {
    expect(await detectPackageManager(host, app)).toBe('pnpm')
  })

  it('puts back a root lockfile the package manager rewrote, so the next deploy is not blocked', async () => {
    await writeFile(join(root, 'pnpm-lock.yaml'), `${LOCK}packageManagerDependencies: {}\n`)
    await settleLockfile(ctx(), { warned: false })
    expect(await readFile(join(root, 'pnpm-lock.yaml'), 'utf8')).toBe(LOCK)
    expect(git(['status', '--porcelain', '--untracked-files=no'])).toBe('')
    expect(lines.join('\n')).toContain('pnpm rewrote pnpm-lock.yaml during the deploy')
  })

  it('C11 reads the root lockfile instead of passing in silence', async () => {
    await writeFile(join(app, 'package.json'), '{"name":"api","packageManager":"pnpm@12.3.4"}\n')
    const findings = await lockfileFindings(ctx())
    expect(findings.map((f) => f.id)).toEqual(['C11'])
    expect(findings[0]!.message).toContain('does not record it')
  })
})
