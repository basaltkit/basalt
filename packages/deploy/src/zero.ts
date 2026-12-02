import { join } from 'node:path'
import { processName, vhostName } from './config.js'
import { DeployError, type DeployContext } from './context.js'

/**
 * Zero-downtime releases over a unix socket (RFC 0012). The proxy targets
 * `/run/basalt/<app>/current.sock`, a link the deploy moves between
 * `blue.sock` and `green.sock`; the colour that is not serving is started,
 * checked on its own socket, and only then given the traffic.
 */

export type Colour = 'blue' | 'green'
export const COLOURS: readonly Colour[] = ['blue', 'green']

/** Root creates it (install, through tmpfiles.d: 2770, the app user, the proxy's group); /run is a tmpfs. */
export const socketDir = (app: string) => `/run/basalt/${app}`
export const socketPath = (app: string, colour: Colour) => join(socketDir(app), `${colour}.sock`)
export const currentSocket = (app: string) => join(socketDir(app), 'current.sock')
export const other = (colour: Colour): Colour => (colour === 'blue' ? 'green' : 'blue')
export const colourName = (ctx: DeployContext, colour: Colour) => `${processName(ctx.config)}-${colour}`

/** On for this config: `pm2({ zeroDowntime: true })` or `compose({ zeroDowntime: true })`. */
export function zeroDowntime(ctx: DeployContext): boolean {
  return ctx.config.runtime.zeroDowntime === true
}

export const drainSeconds = (ctx: DeployContext): number => ctx.config.runtime.drainSeconds ?? 10

/** The colour `current.sock` points at, if any. */
export async function activeColour(ctx: DeployContext): Promise<Colour | undefined> {
  const target = await ctx.host.readlink(currentSocket(ctx.config.app))
  const name = target?.split('/').at(-1)
  return name === 'blue.sock' ? 'blue' : name === 'green.sock' ? 'green' : undefined
}

/** The directory install made: without it there is nowhere to listen. */
export async function socketDirProblem(ctx: DeployContext): Promise<string | undefined> {
  const dir = socketDir(ctx.config.app)
  const stat = await ctx.host.stat(dir)
  if (stat?.kind !== 'dir') return `${dir} does not exist`
  if (stat.uid !== ctx.host.uid()) return `${dir} is not this user's (uid ${stat.uid})`
  return undefined
}

/**
 * Point `current.sock` at `colour`, atomically: a new link beside it, then
 * `rename(2)` over the old one — a request sees the old target or the new
 * one, never no socket.
 */
export async function switchTo(ctx: DeployContext, colour: Colour): Promise<void> {
  const current = currentSocket(ctx.config.app)
  const next = `${current}.${colour}.tmp`
  if (await ctx.host.exists(next)) await ctx.host.removeFile(next)
  await ctx.host.symlink(`${colour}.sock`, next)
  await ctx.host.rename(next, current)
}

/**
 * What the colour's process gets on top of the usual environment: where to
 * listen instead of PORT. The preload (pm2.ts) does the rest.
 */
export function listenEnv(ctx: DeployContext, colour: Colour, port: number): Record<string, string> {
  return { BASALT_LISTEN_SOCKET: socketPath(ctx.config.app, colour), BASALT_LISTEN_PORT: String(port) }
}

/** What a vhost or Caddy site targets: the socket once it is used, else the port. */
export type Upstream = { kind: 'tcp'; port: number } | { kind: 'socket'; path: string }

/**
 * The upstream install writes: the socket when zero-downtime is on AND a
 * release already listens there (`current.sock` exists) — before that, the
 * proxy keeps the port, so moving an app over never has a gap (RFC 0012 §2).
 */
export async function installUpstream(ctx: DeployContext, port: number, zero: boolean): Promise<Upstream> {
  if (zero && await ctx.host.exists(currentSocket(ctx.config.app))) return { kind: 'socket', path: currentSocket(ctx.config.app) }
  return { kind: 'tcp', port }
}

/** The socket paths a vhost proxies to (`unix:/run/basalt/acme/current.sock|http://…`). */
export function proxiedSockets(text: string): string[] {
  return [...text.matchAll(/^\s*(?:ProxyPass\s+(?:"[^"]*"|\S+)\s+"?unix:([^|"\s]+)\||reverse_proxy\s+unix\/(\S+))/gim)].map((m) => (m[1] ?? m[2]) as string)
}

export function requireSocketDir(problem: string | undefined, ctx: DeployContext): void {
  if (problem) throw new DeployError(`zero-downtime: ${problem} — install creates it (/etc/tmpfiles.d/basalt-${ctx.config.app}.conf): run install-plan, then the root command it prints`)
}

/** The proxy's own files say it targets current.sock. */
export async function proxyUsesSocket(ctx: DeployContext): Promise<boolean> {
  const proxy = ctx.config.proxy
  const files: string[] = []
  if (proxy?.kind === 'apache') {
    const root = proxy.root ?? '/etc/apache2'
    // What Apache serves (sites-enabled), else the file it links to.
    for (const file of proxy.managed === false ? proxy.vhosts ?? [] : [vhostName(ctx.config) as string]) files.push(join(root, 'sites-enabled', file), join(root, 'sites-available', file))
  } else if (proxy?.kind === 'caddy') {
    files.push(join(proxy.root ?? '/etc/caddy', 'sites', `${ctx.config.app}.caddy`))
  }
  for (const file of files) {
    if (proxiedSockets(await ctx.host.readFile(file) ?? '').includes(currentSocket(ctx.config.app))) return true
  }
  return false
}
