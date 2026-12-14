/**
 * What this server runs the app with — the facts the operator otherwise checks
 * by hand over SSH: which Node (and whether it comes from nvm or the system),
 * the package manager, pm2/Docker/Compose, the proxy, the OS, the addresses,
 * the zero-downtime state and the certificate.
 *
 * Read in the same `metrics` call the Server screen of @basaltkit/deploy-ui
 * already makes: no extra SSH round trip, a handful of local `--version`
 * probes in parallel. Everything is read; nothing is changed.
 *
 * Deliberately left out: the PUBLIC IP (finding it means asking a third-party
 * service, and the deploy makes no request the operator did not ask for — the
 * local addresses and what the domain resolves to are shown instead), and any
 * history (that needs an agent; this reads on demand).
 */
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { below, minimumVersion } from './checks.js'
import { processName } from './config.js'
import type { DeployContext } from './context.js'
import type { EnvironmentInfo, Finding } from './protocol.js'
import { pm2Exec } from './pm2.js'
import { VERSION } from './version.js'
import { activeColour, currentSocket, proxyUsesSocket, zeroDowntime } from './zero.js'

/** Version probes run outside the checkout (pnpm ≥ 12 reads the project's packageManager inside it). */
const OUTSIDE = { cwd: tmpdir() }

/** Where a Node binary comes from, by its path. */
export function nodeSource(execPath: string): EnvironmentInfo['node']['source'] {
  if (/\/\.nvm\//.test(execPath)) return 'nvm'
  if (/\/\.volta\//.test(execPath)) return 'volta'
  if (/\/(?:\.fnm|fnm)\//.test(execPath)) return 'fnm'
  if (/\/\.asdf\//.test(execPath)) return 'asdf'
  if (/^\/(?:usr\/(?:local\/)?bin|bin|opt\/homebrew\/bin)\//.test(execPath)) return 'system'
  return 'other'
}

/** `/etc/os-release` → PRETTY_NAME. */
export function parseOsRelease(text: string | undefined): string | undefined {
  const m = text ? /^PRETTY_NAME="?([^"\n]+)"?$/m.exec(text) : null
  return m?.[1]
}

/** `getent ahosts <domain>` → the distinct addresses. */
export function parseGetent(stdout: string): string[] {
  return [...new Set(stdout.split('\n').map((l) => l.trim().split(/\s+/)[0] ?? '').filter((a) => /^[\d.]+$|:/.test(a)))]
}

/** The first `x.y.z` in a `--version` output («Docker version 27.3.1, build ce12230», «Server version: Apache/2.4.58 (Ubuntu)»). */
export function versionIn(text: string): string | undefined {
  return /(\d+\.\d+(?:\.\d+)?)/.exec(text)?.[1]
}

async function probe(ctx: DeployContext, command: string, args: string[]): Promise<string | undefined> {
  const r = await ctx.host.exec(command, args, OUTSIDE)
  return r.code === 0 ? (r.stdout || r.stderr).trim() : undefined
}

/** What pm2 says about this app's processes: the Node each one runs with. */
async function pm2Processes(ctx: DeployContext): Promise<EnvironmentInfo['pm2']> {
  const r = await pm2Exec(ctx, ['jlist'], OUTSIDE)
  if (r.code !== 0) return undefined
  let list: Array<{ name?: string; pm2_env?: { status?: string; node_version?: string; exec_interpreter?: string; version?: string } }> = []
  try { list = JSON.parse(r.stdout.slice(r.stdout.indexOf('['))) as typeof list } catch { return undefined }
  const base = processName(ctx.config)
  const mine = list.filter((p) => p.name === base || p.name?.startsWith(`${base}-`))
  const version = list[0]?.pm2_env?.version
  return {
    ...(version ? { version } : {}),
    processes: mine.map((p) => ({
      name: p.name ?? '?',
      status: p.pm2_env?.status ?? 'unknown',
      ...(p.pm2_env?.node_version ? { nodeVersion: p.pm2_env.node_version.replace(/^v?/, 'v') } : {}),
      ...(p.pm2_env?.exec_interpreter && p.pm2_env.exec_interpreter !== 'node' ? { interpreter: p.pm2_env.exec_interpreter } : {}),
    })),
  }
}

/**
 * `light` (plan): skips what the preflight already checks itself — the certificate (C8) and the
 * zero-downtime socket — so a plan does not probe them twice.
 */
export async function collectEnvironment(ctx: DeployContext, options: { light?: boolean } = {}): Promise<{ environment: EnvironmentInfo; findings: Finding[] }> {
  const { host, config } = ctx
  const compose = config.runtime.kind === 'compose'
  const docker = compose || config.infra?.kind === 'docker'
  const proxy = config.proxy?.kind === 'apache' || config.proxy?.kind === 'caddy' ? config.proxy.kind : undefined

  const [nodeOut, pm, osRelease, uname, ips, resolved, groups, pm2, dockerVersion, dockerInfo, composeVersion, proxyVersion, pkgText] = await Promise.all([
    probe(ctx, 'node', ['-p', 'process.version + " " + process.execPath']),
    probe(ctx, ctx.pm, ['--version']),
    host.readFile('/etc/os-release'),
    probe(ctx, 'uname', ['-srm']),
    probe(ctx, 'hostname', ['-I']),
    probe(ctx, 'getent', ['ahosts', config.domain]),
    probe(ctx, 'id', ['-nG']),
    config.runtime.kind === 'pm2' ? pm2Processes(ctx) : Promise.resolve(undefined),
    docker ? probe(ctx, 'docker', ['version', '--format', '{{.Server.Version}}']) : Promise.resolve(undefined),
    docker ? probe(ctx, 'docker', ['info', '--format', '{{json .SecurityOptions}}']) : Promise.resolve(undefined),
    compose ? probe(ctx, 'docker', ['compose', 'version', '--short']) : Promise.resolve(undefined),
    proxy === 'apache' ? probe(ctx, 'apache2', ['-v']) : proxy === 'caddy' ? probe(ctx, 'caddy', ['version']) : Promise.resolve(undefined),
    host.readFile(join(ctx.dir, 'package.json')),
  ])

  const [nodeVersion, execPath] = nodeOut ? [nodeOut.split(' ')[0]!, nodeOut.slice(nodeOut.indexOf(' ') + 1)] : [undefined, undefined]
  let engines: string | undefined
  try { engines = (JSON.parse(pkgText ?? '{}') as { engines?: { node?: string } }).engines?.node } catch { /* C9 says it in the preflight */ }

  const findings: Finding[] = []
  const environment: EnvironmentInfo = {
    deployVersion: VERSION,
    node: nodeVersion && execPath
      ? { version: nodeVersion, execPath, source: nodeSource(execPath), user: host.env['USER'] ?? host.env['LOGNAME'] ?? 'unknown', ...(engines ? { engines } : {}) }
      : { version: 'not on PATH', execPath: '', source: 'other', user: host.env['USER'] ?? 'unknown', ...(engines ? { engines } : {}) },
    ...(pm ? { packageManager: { name: ctx.pm, version: pm } } : {}),
    ...(osRelease || uname ? { os: { ...(parseOsRelease(osRelease) ? { name: parseOsRelease(osRelease)! } : {}), ...(uname ? { kernel: uname } : {}) } } : {}),
    addresses: ips ? ips.split(/\s+/).filter(Boolean) : [],
    domain: { name: config.domain, resolvesTo: resolved ? parseGetent(resolved) : [] },
    ...(groups ? { groups: groups.split(/\s+/).filter(Boolean) } : {}),
    ...(pm2 ? { pm2 } : {}),
  }

  if (docker) {
    const rootless = /rootless/.test(dockerInfo ?? '')
    environment.docker = dockerVersion
      ? { version: dockerVersion, rootless, ...(composeVersion ? { compose: composeVersion } : {}), userInGroup: rootless || (environment.groups ?? []).includes('docker') }
      : { version: 'not available', rootless: false, userInGroup: false }
    if (dockerVersion && !environment.docker.rootless && !environment.docker.userInGroup) {
      findings.push({ id: 'environment', level: 'warning', message: `${environment.node.user} is not in the docker group: docker commands need sudo`, fix: `sudo usermod -aG docker ${environment.node.user}, then log in again` })
    }
  }
  if (proxy) environment.proxy = { kind: proxy, ...(proxyVersion ? { version: versionIn(proxyVersion) ?? proxyVersion.split('\n')[0]! } : {}) }

  if (!options.light && zeroDowntime(ctx)) {
    const [colour, socket, proxied] = await Promise.all([activeColour(ctx), host.exists(currentSocket(config.app)), proxy ? proxyUsesSocket(ctx) : Promise.resolve(false)])
    environment.zeroDowntime = { ...(colour ? { activeColour: colour } : {}), currentSocket: socket, proxyOnSocket: proxied }
    if (proxy && !proxied) findings.push({ id: 'environment', level: 'warning', message: `zeroDowntime is on but the proxy still targets the TCP port, not ${currentSocket(config.app)}`, fix: 'run install-plan, then the root command it prints (RFC 0012 §2)' })
  }

  const cert = options.light ? { error: 'skipped' } : await host.tlsCertificate(config.domain)
  if (!('error' in cert)) {
    environment.tls = { validTo: cert.validTo.toISOString(), daysLeft: Math.floor((cert.validTo.getTime() - host.now().getTime()) / 86_400_000), trusted: cert.trusted, names: cert.names }
  }

  // The Node the app runs with must be the one its engines ask for — and the same one the deploy builds with.
  const wanted = minimumVersion(engines)
  const running = minimumVersion(nodeVersion)
  if (wanted && running && below(running, wanted)) {
    findings.push({ id: 'environment', level: 'warning', message: `node ${nodeVersion} on PATH is older than engines.node (${engines})` })
  }
  for (const p of environment.pm2?.processes ?? []) {
    if (p.nodeVersion && nodeVersion && p.nodeVersion.split('.')[0] !== nodeVersion.split('.')[0]) {
      findings.push({ id: 'environment', level: 'warning', message: `pm2 runs ${p.name} with Node ${p.nodeVersion}, but the deploy builds with ${nodeVersion} (${execPath})`, fix: 'pm2 keeps the interpreter it was started with: pm2 delete it and let the next deploy start it, or pm2 update' })
    }
  }
  return { environment, findings }
}

/** One line for `plan` and the terminal (without the deploy's own version: it changes every release, the line should not). */
export function environmentLine(e: EnvironmentInfo): string {
  const parts = [
    e.node.execPath ? `node ${e.node.version} (${e.node.source}${e.node.user ? `, ${e.node.user}` : ''})` : 'node: not on PATH',
    e.packageManager ? `${e.packageManager.name} ${e.packageManager.version}` : undefined,
    e.pm2?.version ? `pm2 ${e.pm2.version}` : undefined,
    e.docker ? `docker ${e.docker.version}${e.docker.rootless ? ' rootless' : ''}${e.docker.compose ? `, compose ${e.docker.compose}` : ''}` : undefined,
    e.proxy ? `${e.proxy.kind}${e.proxy.version ? ` ${e.proxy.version}` : ''}` : undefined,
    e.os?.name,
  ]
  return parts.filter(Boolean).join(' · ')
}
