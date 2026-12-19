import { dirname, join } from 'node:path'
import { APACHE_SECURITY_HEADERS, extraProcesses, vhostName, type ApacheProxy } from './config.js'
import { DeployError, INSTALL_COMMAND, type DeployContext, type Finding } from './context.js'
import { lineDiff } from './diff.js'
import { APT } from './system.js'
import { currentSocket, installUpstream, proxiedSockets, type Upstream } from './zero.js'

/**
 * The Apache target (RFC 0006 §11.3): the vhost is written ONLY by `install`,
 * as root, once. Every deploy compares what is installed with what `install`
 * would write now and prints the difference — it never rewrites a vhost in
 * production. Writing Apache configuration is root-equivalent (`CustomLog
 * "|cmd"` runs a command as root), so it is never delegated to the app user.
 */

const apacheOf = (ctx: DeployContext): ApacheProxy => {
  if (ctx.config.proxy?.kind !== 'apache') throw new Error('not an apache proxy')
  return ctx.config.proxy
}

export function vhostPaths(ctx: DeployContext) {
  const proxy = apacheOf(ctx)
  const root = proxy.root ?? '/etc/apache2'
  const file = vhostName(ctx.config) as string
  return { root, file, available: join(root, 'sites-available', file), enabled: join(root, 'sites-enabled', file) }
}

export function renderVhost(ctx: DeployContext, port: number, upstream: Upstream = { kind: 'tcp', port }): string {
  const proxy = apacheOf(ctx)
  const { app, domain } = ctx.config
  const alias = ctx.config.tenants === 'subdomain' ? `  ServerAlias *.${domain}\n` : ''
  const webRoot = join(ctx.dir, proxy.webRoot)
  const prefix = proxy.apiPrefix.replace(/\/$/, '')
  // apiPrefix '': the whole host is the API — no web root at all.
  const apiOnly = prefix === ''
  const cert = `/etc/letsencrypt/live/${proxy.certName ?? domain}`
  // Zero-downtime (RFC 0012): the socket link the deploy moves; a new connection per request, so a move is seen at once.
  const target = upstream.kind === 'socket' ? `"unix:${upstream.path}|http://localhost/"` : `http://127.0.0.1:${port}/`
  const reverse = upstream.kind === 'socket' ? 'http://localhost/' : `http://127.0.0.1:${port}/`
  const options = upstream.kind === 'socket' ? 'upgrade=websocket disablereuse=on' : 'upgrade=websocket'
  // Apache checks a link against the options of the directory that holds it:
  // a parent the app user can write (/home/<user>) could hold a link swapped
  // in for the checkout itself, judged by the server's <Directory /> (which
  // follows links), not by the blocks below. Every directory above the
  // checkout gets the same rule.
  const above: string[] = []
  for (let parent = dirname(ctx.dir); parent !== '/' && parent !== '.'; parent = dirname(parent)) above.unshift(parent)
  const parents = above.map((parent) => `  <Directory ${parent}>
    Options -FollowSymLinks +SymLinksIfOwnerMatch
  </Directory>
`).join('')
  // Every response of the site — the web root's files included, which the
  // API's own headers never reach. `setifempty`: an API answer keeps its own.
  const headers = Object.entries({ ...APACHE_SECURITY_HEADERS, ...(proxy.headers ?? {}) })
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    .map(([name, value]) => `  Header setifempty ${name} "${value}"\n`)
    .join('')
  const headerBlock = headers ? `\n  # Security headers (proxy.headers in deploy.config.ts changes them).\n${headers}` : ''
  return `# Written by basalt-deploy install for "${app}". Deploys compare this file with
# what install would write and print the difference; they never rewrite it.
# To change it: edit deploy.config.ts, run ${INSTALL_COMMAND}
# as the app user, then the root command it prints.

<VirtualHost *:80>
  ServerName ${domain}
${alias}  RewriteEngine On
  RewriteRule ^ https://%{HTTP_HOST}%{REQUEST_URI} [L,R=301]
</VirtualHost>

<IfModule mod_ssl.c>
<VirtualHost *:443>
  ServerName ${domain}
${alias}${apiOnly ? `
  # The whole host is the API (apiPrefix ''): no DocumentRoot, nothing of the
  # checkout is served as a file. Every path reaches the app as is; the Host
  # header is kept — the tenant is read from it.
  ProxyPreserveHost On
  RequestHeader set X-Forwarded-Proto "https"
  ProxyPass / ${target} ${options}
  ProxyPassReverse / ${reverse}
` : `
  DocumentRoot ${webRoot}
  # The checkout is the app user's: a link it plants is followed only to a
  # file it owns too (never to /, nor to another site's files), and no
  # .htaccess turns that back on.
${parents}  <Directory ${ctx.dir}>
    Options -Indexes -FollowSymLinks +SymLinksIfOwnerMatch
    AllowOverride None
  </Directory>
  <Directory ${webRoot}>
    Require all granted
    Options -Indexes -FollowSymLinks +SymLinksIfOwnerMatch
    AllowOverride None
    FallbackResource /index.html
  </Directory>

  # The API: ${prefix}/x reaches the app as /x. The Host header is kept — the
  # tenant is read from it.
  ProxyPreserveHost On
  RequestHeader set X-Forwarded-Proto "https"
  ProxyPass ${prefix}/ ${target} ${options}
  ProxyPassReverse ${prefix}/ ${reverse}
`}${headerBlock}
  SSLEngine on
  SSLCertificateFile ${cert}/fullchain.pem
  SSLCertificateKeyFile ${cert}/privkey.pem

  ErrorLog \${APACHE_LOG_DIR}/${app}-error.log
  CustomLog \${APACHE_LOG_DIR}/${app}-access.log combined
</VirtualHost>
</IfModule>
`
}

/** The ports a vhost proxies to on this machine. */
export function proxiedPorts(vhost: string): number[] {
  // Path and URL may be quoted (`ProxyPass "/api/" "http://127.0.0.1:3001/"`):
  // unquoted-only matching found no port in that form and C1 passed in silence.
  return [...vhost.matchAll(/^\s*ProxyPass\s+(?:"[^"]*"|\S+)\s+"?(?:https?|wss?):\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)/gim)].map((m) => Number(m[1]))
}

/**
 * `managed: false` (RFC 0006 §13.4): the app's own vhosts, checked — each one
 * linked into sites-enabled (C2) and every local ProxyPass on the upstream
 * port (C1) — and never rendered, diffed or written.
 */
async function unmanagedPreflight(ctx: DeployContext, port: number): Promise<Finding[]> {
  const proxy = apacheOf(ctx)
  const root = proxy.root ?? '/etc/apache2'
  const findings: Finding[] = []
  // A vhost may proxy to any process of the app (BK-021): the main one and
  // every `runtime.processes` entry, e.g. /api to the API, the rest to Next.
  const ours = new Map<number, string>([[port, 'the app'], ...extraProcesses(ctx.config).map((p) => [p.port, `"${p.name}"`] as [number, string])])
  for (const file of proxy.vhosts ?? []) {
    const available = join(root, 'sites-available', file)
    const enabled = join(root, 'sites-enabled', file)
    const stat = await ctx.host.stat(enabled)
    if (!stat) {
      findings.push({ id: 'proxy', level: 'error', message: `sites-enabled/${file} does not exist`, fix: `sudo a2ensite ${file} && sudo apachectl configtest && sudo systemctl reload apache2` })
      continue
    }
    if (stat.kind === 'file') {
      const copy = await ctx.host.readFile(enabled)
      const original = await ctx.host.readFile(available)
      findings.push({
        id: 'C2',
        level: 'error',
        message: `sites-enabled/${file} is a regular file, not a link to sites-available — ${copy === original ? 'identical today, but edits to sites-available will not be served' : 'and it DIFFERS from sites-available: Apache serves the copy'}`,
        fix: `after merging any difference into sites-available/${file}: sudo rm ${enabled} && sudo a2ensite ${file} && sudo apachectl configtest && sudo systemctl reload apache2`,
      })
    } else if (stat.kind === 'symlink') {
      const target = await ctx.host.readlink(enabled)
      if (target !== `../sites-available/${file}` && target !== available) {
        findings.push({ id: 'C2', level: 'error', message: `sites-enabled/${file} links to ${target}, not to sites-available/${file}` })
      }
    }
    const served = await ctx.host.readFile(enabled)
    findings.push(...socketFindings(ctx, served ?? '', file, `edit the ProxyPass lines of sites-available/${file} (basalt-deploy vhost prints them), then sudo apachectl configtest && sudo systemctl reload apache2`))
    for (const proxied of proxiedPorts(served ?? '')) {
      if (!ours.has(proxied)) {
        const reached = [...ours].map(([p, who]) => (ours.size === 1 ? String(p) : `${p} (${who})`)).join(', ')
        findings.push({ id: 'C1', level: 'error', message: `${file} proxies to 127.0.0.1:${proxied}, but the app is reached on ${reached}`, fix: `edit the ProxyPass lines of sites-available/${file}, then sudo apachectl configtest && sudo systemctl reload apache2` })
      }
    }
  }
  return findings
}

export async function apachePreflight(ctx: DeployContext, port: number): Promise<Finding[]> {
  if (apacheOf(ctx).managed === false) return unmanagedPreflight(ctx, port)
  const { host } = ctx
  const paths = vhostPaths(ctx)
  const findings: Finding[] = []
  const enabled = await host.stat(paths.enabled)
  const available = await host.readFile(paths.available)
  if (!enabled && available === undefined) {
    return [{ id: 'proxy', level: 'error', message: `no Apache vhost ${paths.file} yet`, fix: `${INSTALL_COMMAND} (once per server)` }]
  }
  if (!enabled) {
    findings.push({ id: 'proxy', level: 'error', message: `${paths.file} is in sites-available but not enabled`, fix: `sudo a2ensite ${paths.file} && sudo systemctl reload apache2` })
  } else if (enabled.kind === 'file') {
    // C2 — a copy in sites-enabled is what Apache loads; the file everyone
    // edits is in sites-available. The wildcard certificate went into the
    // second and was never served.
    const copy = await host.readFile(paths.enabled) ?? ''
    const same = available !== undefined && copy === available
    findings.push({
      id: 'C2',
      level: 'error',
      message: `sites-enabled/${paths.file} is a regular file, not a link to sites-available — ${same ? 'identical today, but edits to sites-available will not be served' : 'and it DIFFERS from sites-available: Apache serves the copy'}`,
      fix: `${INSTALL_COMMAND} (replaces it with a link, after showing the diff)`,
    })
  } else if (enabled.kind === 'symlink') {
    const target = await host.readlink(paths.enabled)
    if (target !== `../sites-available/${paths.file}` && target !== paths.available) {
      findings.push({ id: 'C2', level: 'error', message: `sites-enabled/${paths.file} links to ${target}, not to sites-available/${paths.file}` })
    }
  }

  const served = enabled?.kind === 'file' ? await host.readFile(paths.enabled) : available
  if (served !== undefined) {
    // C1 — the incident itself: the vhost proxied to :3000 (Apache's own
    // port on that server) while the app listened on :3002.
    for (const proxied of proxiedPorts(served)) {
      if (proxied !== port) {
        findings.push({
          id: 'C1',
          level: 'error',
          message: `the vhost proxies to 127.0.0.1:${proxied}, but the app listens on ${port}`,
          fix: `${INSTALL_COMMAND} (shows the diff and rewrites it)`,
        })
      }
    }
    findings.push(...socketFindings(ctx, served, paths.file, `${INSTALL_COMMAND} (shows the diff and rewrites it)`))
    const diff = lineDiff(served, renderVhost(ctx, port, await installUpstream(ctx, port, zeroOn(ctx))))
    if (diff.length > 0) {
      findings.push({
        id: 'vhost',
        level: 'warning',
        message: `the installed vhost differs from what install would write (not changed — audit only):\n${diff.map((l) => `        ${l}`).join('\n')}`,
        fix: `to apply: ${INSTALL_COMMAND}`,
      })
    }
  }
  return findings
}

/**
 * Root only. The certificate the vhost names, before the vhost is written: a
 * vhost pointing at a missing `/etc/letsencrypt/live/<name>` fails
 * `apachectl configtest`, and install then puts every file back and stops.
 * When it is missing, install offers to get one from Let's Encrypt (HTTP-01
 * through the Apache plugin, `certonly`: certbot never edits the vhost), and
 * installs certbot first if it is not there, all after asking. A wildcard
 * (tenants on subdomains) needs a DNS challenge, which install cannot answer.
 * It says how, and stops.
 */
export async function ensureCertificate(ctx: DeployContext): Promise<void> {
  const { host } = ctx
  const { domain } = ctx.config
  const name = apacheOf(ctx).certName ?? domain
  const live = `/etc/letsencrypt/live/${name}`
  if ((await host.stat(join(live, 'fullchain.pem'))) !== undefined) return
  if (ctx.config.tenants === 'subdomain') {
    throw new DeployError(
      `no TLS certificate at ${live}, and tenants on subdomains need a wildcard (*.${domain}), which Let's Encrypt issues only over DNS. ` +
        `Get it with your DNS provider's certbot plugin, or by hand: certbot certonly --manual --preferred-challenges dns --cert-name ${name} -d ${domain} -d '*.${domain}'. Then run install again`,
    )
  }
  const certbot = (await host.exec('sh', ['-c', 'command -v certbot'])).code === 0
  const steps: string[][] = [
    ...(certbot ? [] : [[...APT, 'install', '-y', '-qq', 'certbot', 'python3-certbot-apache']]),
    ['certbot', 'certonly', '--apache', '--non-interactive', '--agree-tos', '--register-unsafely-without-email', '--cert-name', name, '-d', domain],
  ]
  const byHand = steps.map((step) => step.join(' ')).join(' && ')
  host.out.info(`no TLS certificate for ${domain} at ${live}: the vhost would not load without one.`)
  host.out.info(`install can get one from Let's Encrypt (${domain} must already point at this server, and port 80 be open):`)
  for (const step of steps) host.out.info(`  + ${step.join(' ')}`)
  if (!(await host.confirm(`Get a certificate for ${domain} from Let's Encrypt (you accept its terms, https://letsencrypt.org/repository/)?`))) {
    throw new DeployError(`no TLS certificate at ${live}: get one, then run install again:\n  ${byHand}`)
  }
  for (const step of steps) {
    const result = await host.exec(step[0] as string, step.slice(1))
    if (result.code !== 0) {
      const tail = (result.stderr || result.stdout).trim().split('\n').slice(-4).join('\n')
      throw new DeployError(`${step.slice(0, 2).join(' ')} failed (exit ${result.code}); nothing was written:\n${tail}`)
    }
  }
  host.out.ok(`certificate for ${domain} in ${live} (certbot renews it on its own timer)`)
}

/** Root only. Writes the vhost (after showing the diff and asking), links it, configtest, reload. */
export async function apacheInstall(ctx: DeployContext, port: number, backupDir: string): Promise<void> {
  const { host } = ctx
  await ensureCertificate(ctx)
  const paths = vhostPaths(ctx)
  const wanted = renderVhost(ctx, port, await installUpstream(ctx, port, zeroOn(ctx)))
  const stamp = host.now().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '')
  const restore: Array<() => Promise<void>> = []

  const current = await host.readFile(paths.available)
  if (current !== wanted) {
    if (current !== undefined) {
      host.out.info(`sites-available/${paths.file} would change:`)
      for (const line of lineDiff(current, wanted)) host.out.info(`  ${line}`)
      if (!(await host.confirm(`Write sites-available/${paths.file}?`))) throw new DeployError('vhost not changed (declined)')
      const backup = join(backupDir, `${paths.file}.available-${stamp}`)
      await host.copyFile(paths.available, backup, 0o600)
      restore.push(() => host.copyFile(backup, paths.available, 0o644))
    } else {
      restore.push(() => host.remove(paths.available))
    }
    await host.writeFile(paths.available, wanted, 0o644)
  }

  const enabled = await host.stat(paths.enabled)
  if (enabled?.kind === 'file') {
    host.out.info(`sites-enabled/${paths.file} is a copy; replacing it with a link (the copy is kept in ${backupDir})`)
    const backup = join(backupDir, `${paths.file}.enabled-copy-${stamp}`)
    await host.copyFile(paths.enabled, backup, 0o600)
    await host.remove(paths.enabled)
    restore.push(async () => { await host.remove(paths.enabled); await host.copyFile(backup, paths.enabled, 0o644) })
  }
  if ((await host.stat(paths.enabled))?.kind !== 'symlink') {
    await host.symlink(`../sites-available/${paths.file}`, paths.enabled)
    if (enabled?.kind !== 'file') restore.push(() => host.remove(paths.enabled))
  }

  const mods = await host.exec('a2enmod', ['-q', 'ssl', 'proxy', 'proxy_http', 'rewrite', 'headers'])
  if (mods.code !== 0) host.out.warn(`a2enmod: ${mods.stderr.trim()}`)

  const test = await host.exec('apachectl', ['configtest'])
  if (test.code !== 0) {
    for (const undo of restore.reverse()) await undo()
    throw new DeployError(`apachectl configtest failed — every file was put back as it was:\n${test.stderr.trim()}`)
  }
  const reload = await host.exec('systemctl', ['reload', 'apache2'])
  if (reload.code !== 0) throw new DeployError(`systemctl reload apache2 failed: ${reload.stderr.trim()}`)
  host.out.ok(`${paths.file} installed and Apache reloaded`)
}

/** Zero-downtime is on for this config (an install context carries it from the plan). */
export const zeroOn = (ctx: DeployContext) => ctx.config.runtime.zeroDowntime === true

/** A socket the proxy targets must be this app's `current.sock`, and only with zeroDowntime on. */
export function socketFindings(ctx: DeployContext, text: string, file: string, fix: string): Finding[] {
  const expected = currentSocket(ctx.config.app)
  const findings: Finding[] = []
  for (const socket of proxiedSockets(text)) {
    if (!zeroOn(ctx)) findings.push({ id: 'C1', level: 'error', message: `${file} proxies to the socket ${socket}, but zeroDowntime is off: the app listens on its port`, fix })
    else if (socket !== expected) findings.push({ id: 'C1', level: 'error', message: `${file} proxies to the socket ${socket}, not ${expected}`, fix })
  }
  return findings
}
