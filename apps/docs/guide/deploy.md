# Deploying to a server

`@basaltkit/deploy` deploys a Basalt app to a single Linux server. One command
covers the `.env`, the Docker infra (Postgres, Redis, SeaweedFS), the build, a
database dump before migrating, the migration, PM2 or Docker Compose, Apache or
Caddy, a health check, and a rollback when the new release does not answer.
`@basaltkit/deploy-ui` is an optional web UI for it. It runs on **your**
machine and drives the same commands over your own `ssh`.

This guide follows one app, `acme`, from a fresh server to everyday deploys:
first from the terminal, then from the UI.

![The deploy UI after a finished run: thirteen steps with timings, and the live log ending in "acme e31d0a7 is live at https://acme.example.com"](/guide/deploy/hero-dark.png)

[[toc]]

::: tip The concepts
[Production operations](/guide/deploy-operations) explains the ideas behind this
manual: what protects a release, deploys with no gap, policies and approvals,
the audit trail, backups you can trust, fleets, and what to do when something goes
wrong on a real server.
:::

## How it works {#how-it-works}

![Architecture: on your machine, the browser talks to basalt-deploy-ui on 127.0.0.1, which starts your system ssh. Over SSH, as the app user, the server runs basalt-deploy from the checkout's node_modules: the app, the dedicated infra and the state directory. Below a trust boundary, root runs only its own pinned copy, for bootstrap and install, and reads install-plan.json as data.](/guide/deploy/architecture.svg)

- **No agent on the server.** Every deploy is a plain command, run over SSH as the
  app user in the app's checkout:
  `node node_modules/@basaltkit/deploy/dist/bin.js <command>`. The version is
  the one your lockfile pins.
- **The config is committed.** `deploy.config.ts` at the app root holds no secret.
  `basalt-deploy init --domain=<host>` writes it from the project. The
  [`deploy.config.ts` reference](/guide/deploy-config) documents every
  option.
- **Root is kept apart.** Root runs only its own pinned copy of the tool, from
  outside the checkout, and only for `bootstrap` and `install`. It never loads
  `deploy.config.ts` or the checkout's `node_modules`, and it reads the app
  user's install plan as data. See [Who runs what](#trust-boundary).
- **The UI adds no access.** It listens on `127.0.0.1` only and runs your
  `ssh` binary with your keys and your `known_hosts`. It can do what your SSH
  account can do, and nothing more.

```sh
pnpm add -D @basaltkit/deploy      # in the app, committed with the lockfile
```

::: warning Never add the UI to the app
`@basaltkit/deploy-ui` must not go in the app's `package.json`, not even as a
devDependency. The deploy runs the app's `pnpm install` on the server, which
installs devDependencies, so the UI would land on every server. Run it with
`npx` on your machine ([below](#start-the-ui)).
:::

## The first server {#first-server}

You need a fresh Ubuntu or Debian server with Node, the app's repository, and a
user for the app. In this guide that user is `deploy` and the checkout is
`/srv/acme`.

### Bootstrap, with a pinned version {#bootstrap}

```sh
sudo adduser --disabled-password deploy && sudo git clone <repo> /srv/acme

# root runs its OWN copy, pinned to the version your lockfile records:
cd / && sudo -H npx --yes --package=@basaltkit/deploy@0.9.0 -- \
  basalt-deploy bootstrap --dir=/srv/acme --user=deploy --dry-run
# read what it would do, then run it again without --dry-run
```

- **Pin the exact version** your `pnpm-lock.yaml` records for
  `@basaltkit/deploy`. `bootstrap` warns when the two differ.
- **`cd /` and `-H` matter.** Inside the checkout, `npx` would pick the
  checkout's own copy, which the app user can change. `-H` gives root its own
  npm cache instead of the user's.
- **`--dir` is required** and is never taken from the working directory. It must
  be an absolute path with no symbolic link in it, made of letters, digits and
  `. _ @ + -`, holding `package.json` and `.git`, and must not be a system
  directory (`/`, `/srv`, `/home`, …). Prefer a checkout under a root-owned
  directory (`/srv/acme`) to one in the user's home: a parent the user can
  write lets it swap the checkout for a link (the Apache vhost guards against
  it; Caddy cannot, and `install` warns).

`bootstrap` installs only what is missing: base packages, Docker with compose,
Node at `engines.node`, and the pnpm your lockfile records. It gives the
checkout and the `docker` group to the user. Then it runs the user's steps **as
the user, in the checkout**: `pnpm install`, `env` (it asks for what it cannot
generate) and `install-plan`. Last, it adds swap and a firewall where needed and
runs `install`. When a step fails, bootstrap stops there. Running it again
redoes nothing that is already done.

The pnpm comes from `pnpm-lock.yaml` when the lockfile records one, else from
`package.json`'s `packageManager`. With neither, bootstrap uses a pnpm 9 or
newer the server already has. If there is none, it stops before doing anything
(in `--dry-run` too) and asks you to run `corepack use pnpm@<version>` in the
project and commit.

`sudo -H npx` needs a **system** Node: sudo does not see a Node that nvm, fnm,
volta or asdf installed for one user, and stops with `npx: command not found`.
On such a server, install Node from NodeSource once, as an administrator. Your
nvm Node keeps running the app. `install-plan` warns about this before it
prints the root command. See [`node` under nvm](#node-path).

::: warning The docker group is root on the machine
A container can mount `/`, so membership in `docker` is root in practice.
`bootstrap` says so. The trust boundary protects against mistakes and a
compromised checkout. It does not protect against the app user itself.
Rootless Docker is the real fix, and it is a later step.
:::

### By hand: install-plan, then the root command {#install-plan}

The same steps without `bootstrap`:

```sh
# as the app user (never root), in the checkout:
pnpm install
node node_modules/@basaltkit/deploy/dist/bin.js env           # writes the .env (asks once), starts the containers, validates
node node_modules/@basaltkit/deploy/dist/bin.js install-plan  # writes the install plan (data) and prints the root command

# once, as an administrator: the command install-plan printed, for example
cd / && sudo -H npx --yes --package=@basaltkit/deploy@0.9.0 -- \
  basalt-deploy install --plan=/srv/acme/.basalt/install-plan.json --user=deploy
```

`install` creates the state directory `/var/lib/basalt/acme`, writes the
Apache or Caddy site, and gives the env files to the user. It prints what it
will do before it writes anything.

### Credentials, TLS and the first deploy {#first-deploy}

`run` fetches the code itself, so store the git credentials once, as the app
user: `git config credential.helper store && git fetch`, or a read-only deploy
key. With a managed Apache vhost, `install` checks the certificate the vhost
names (`/etc/letsencrypt/live/<certName or domain>`) before it writes the vhost.
When the certificate is missing, `install` offers to get one from Let's Encrypt:
it installs certbot if needed and runs `certbot certonly --apache`, which never
edits your vhosts. It asks first, and the domain must already point at the
server. Without a terminal, or if you answer no, it stops and prints the
commands. Tenants on subdomains need a wildcard, which only a DNS challenge
issues (`certbot --dns-cloudflare -d <domain> -d '*.<domain>'`), so issue that
one yourself. With `caddy()`, Caddy issues it. Then deploy:

```sh
sudo -u deploy -H sh -c 'cd /srv/acme && node node_modules/@basaltkit/deploy/dist/bin.js run'
```

::: tip Use `node`, not `pnpm exec`
Run the app user's commands with `node node_modules/@basaltkit/deploy/dist/bin.js`.
pnpm 12 and later rewrites `pnpm-lock.yaml` when the lockfile came from another
pnpm, and the deploy refuses a modified tree. Wrap the command in a two-line
`deploy.sh` if you like.
:::

### How the app gets its `.env` {#env-file}

With `pm2()`, the deploy gives the app the `env.file` it validated (`.env` by
default, or an absolute path such as `/etc/acme/api.env`). pm2 never holds the
values: it records the environment it is given, in its daemon and, on
`pm2 save`, in `~/.pm2/dump.pm2`. So the process gets only `NODE_ENV`, `PORT`,
`HOST`, the file's path (`BASALT_ENV_FILE`) and a small preload in
`NODE_OPTIONS`. Node runs the preload before the app's first module. It loads
the file only in the processes pm2 manages (where pm2 sets `pm_id`), never in
the pm2 CLI or its daemon.

- **Precedence** is the same as `node --env-file`: what is already exported
  wins, so `NODE_ENV`, `PORT` and `HOST` from the deploy beat the file. An
  app's own `--env-file` or `dotenv` still works; loading twice changes nothing.
- **Children** (`pnpm run` → `node`, workers) inherit the values like any
  environment.
- **A file that cannot be read** stops the app with one line,
  `[basalt-deploy] env.file … is not readable (ENOENT)`, never a boot without
  its secrets.
- **`NODE_OPTIONS` set in the file** is passed on before the preload: it would
  come too late for node otherwise.
- **Rotating a secret**: edit the file, then `run` (or
  `pm2 restart <app>-api --update-env`). After a reboot, `pm2 resurrect` reads
  the file again.
- **Opt out** with `pm2({ loadEnv: false })` when the app loads its environment
  itself. It then gets `NODE_ENV`, `PORT` and `HOST` only, and preflight warns
  when the `start` script shows no loader.

Before `@basaltkit/deploy` 0.10, the process got `NODE_ENV`, `PORT` and `HOST`
only. `validate` read the file and passed, then the app booted without its
secrets: `EnvValidationError` and a failed health check.

## Everyday deploys from the terminal {#terminal}

Everything below runs as the app user, in the checkout. The output shown is
real `basalt-deploy` output for the `acme` example app, taken from the
package's own human-mode test transcripts (whose commits are `aaaaaaa` and
`bbbbbbb`).

### `plan`: what a run would do {#plan}

`plan` runs every check, then lists what `run` would do. It asks nothing and
changes nothing a run uses.

```console
$ node node_modules/@basaltkit/deploy/dist/bin.js plan

==> preflight

==> plan — nothing below has run
    fetch: git fetch -- origin +refs/heads/master:refs/remotes/origin/master && git merge --ff-only refs/remotes/origin/master
    env: add APP_SECRET (generated)
    env: add PAYCO_CALLBACK_URL (derived from the domain/port)
    env: ask PAYCO_SECRET_TOKEN
    env: ask SUPPORT_EMAIL
    build: pnpm install (frozen), prisma generate --config prisma.config.ts, web build
    validate: src/env.ts against the new .env
    backup: skipped (backup.beforeMigrate is false)
    migrate: prisma migrate deploy + tenant:migrate
    release: pm2 acme-api on 127.0.0.1:3002
    health: http://127.0.0.1:3002/health (Host: acme.example.com), then https://acme.example.com/api/health
    commits: 3 to go out (aaaaaaa → bbbbbbb)
```

The last line is what the run would deploy: the commits between the checkout's
`HEAD` and the tip of the branch on the remote. To read them, `plan` fetches
the branch into a private ref (`refs/basalt-deploy/preview`, deleted again)
and never into `refs/remotes/<remote>/<branch>`, the ref `run` merges from. The
checkout, `HEAD` and the tracking ref stay as they were. A rewritten branch says
so (`the branch was rewritten — … run refuses it`). If the list cannot be read
(no network, a shallow clone, a commit a force-push took away), the line says
`unavailable` and why. That never blocks the plan or the deploy. The list
itself is in the `--json` result.

### `run`: deploy {#run}

`run` goes through preflight, fetch, env, infra, build, validate, backup,
migrate, release, health and record:

![A terminal running basalt-deploy run: each step under a "==> step" heading, green "ok" lines for the .env, the release and both health checks, ending with "acme bbbbbbb is live at https://acme.example.com" and exit code 0](/guide/deploy/terminal-run.png)

A preflight problem stops the run before anything changes:

```console
$ node node_modules/@basaltkit/deploy/dist/bin.js run

==> preflight
    error [git] tracked files are modified on the server:
         M src/app.ts
      → git stash (or commit them where they belong); a deploy builds what is committed
    error preflight: 1 problem(s) above — nothing was changed
```

When the new release does not answer, the deploy puts the previous commit back
and exits `1`:

```console
==> health
    error the app does not answer on http://127.0.0.1:3002/health

==> restoring the code to aaaaaaa
    pnpm install --frozen-lockfile
    pnpm exec prisma generate --config prisma.config.ts
    pnpm --dir web run build

==> release aaaaaaa
    ok acme-api restarted (pnpm run start, port 3002)
    ok back on aaaaaaa
```

A failed migration is recorded as `failed-migration`, and the deploy prints the
`pg_restore` command for the dump it took before migrating. A release that
applied a migration listed in `destructive` is never rolled back automatically.

### `status` {#status}

`status` shows where the code comes from, the last releases (who deployed and
from where), the process, the deploy lock and any hold:

```console
$ node node_modules/@basaltkit/deploy/dist/bin.js status

==> acme — last 0 release(s)
    source: origin/main (github.com/acme/app)
    no deploy running
    pm2 acme-api: online (pid 4242, /srv/acme)
```

### `request`, `approve`, `approvals`: two-person approval {#approvals}

With [`policy.approval`](/guide/deploy-config#policy), a run needs a second
person's approval for the exact commit it brings.

```console
alice$ node node_modules/@basaltkit/deploy/dist/bin.js request --note="release 2026.12"
    ok request 3f9a1c0e5b7d for e8e8e8e (main), by alice (SHA256:…); expires 2026-12-01T10:00:00.000Z
bob$ node node_modules/@basaltkit/deploy/dist/bin.js approve 3f9a1c0e5b7d
    ok request 3f9a1c0e5b7d for e8e8e8e approved by bob: the next run deploys it (until 2026-12-01T10:00:00.000Z)
alice$ node node_modules/@basaltkit/deploy/dist/bin.js run
```

`approvals` lists the requests and their state (pending, approved, used,
expired). The request, the approval and the release that used it are all in the
[audit log](#audit). In the UI, **Plan & deploy** shows the request, a
**Request approval** button, and **Approve** for the second person; **Deploy…**
waits for an approved request.

### `restore-drill`: test the last dump {#restore-drill}

A backup is only as good as its last restore. `restore-drill` restores the
newest dump (or `--dump=<file>`, one in the backup directory) into a scratch
database next to the real one, counts its tables, and drops the scratch
database. The real database is never written to. It takes the deploy lock, so a
drill never overlaps a migration, and it is recorded in the
[audit log](#audit), pass or fail.

```console
$ node node_modules/@basaltkit/deploy/dist/bin.js restore-drill
    ok /var/lib/basalt/acme/backups/20261130T090000-e8e8e8e.dump restores: 42 table(s) in 6s (scratch database acme_drill_20261130t101500, dropped)
```

The database user needs `CREATEDB`. Run it on a schedule (cron, as the app user)
to keep proof that the backups restore.

### `audit`: the audit log {#audit}

`audit` lists the last entries of `<state dir>/audit.log`: every release and
hold, with who, from where, which SSH key and any policy override. It takes no
lock.

```console
$ node node_modules/@basaltkit/deploy/dist/bin.js audit --verify
    ok audit log intact: 214 entries chained, head 3f9a1c0e5b7d2a48 (compare with the chain= of the last syslog line), /var/lib/basalt/acme/audit.log
$ node node_modules/@basaltkit/deploy/dist/bin.js audit --format=csv --since=2026-01-01 > deploys-2026.csv
```

`--verify` walks the chain and exits 1 at the first broken line, naming it.
`--format=csv` or `--format=json` writes every entry to stdout, for an auditor or
a spreadsheet. CSV cells that a spreadsheet would run as a formula are quoted as
text. `--since=<date>` keeps the entries from that date.

### `notify`: test the notifications {#notify}

`notify` sends a test message to every [`notify`](/guide/deploy-config#notify)
target and says how each answered. It takes no lock. `--event=<e>` sends the
message of one event instead, for example `--event=rolled-back`.

```console
$ node node_modules/@basaltkit/deploy/dist/bin.js notify
    ok slack:SLACK_DEPLOY_WEBHOOK: sent (200)
    error webhook:OPS_WEBHOOK: OPS_WEBHOOK is not set (in /var/lib/basalt/acme/deploy.env or the environment)
```

### `metrics`: what the server has left {#metrics}

`metrics` reads the disk, the memory, the load and what Docker keeps on the
server. It only reads: no lock, so it is safe while a deploy runs. The UI's
[Server screen](#ui-server) shows the same numbers.

```console
$ node node_modules/@basaltkit/deploy/dist/bin.js metrics

==> acme — web-1
    disk /: 96% used, 2.3 GB free of 48.0 GB (/srv/acme, /var/lib/docker)
    memory: 3.1 GB available of 7.8 GB; swap 0.0 GB free of 0.0 GB
    load: 0.52 0.71 0.80 on 4 CPU(s)
    docker images: 19.2 GB (10.6 GB reclaimable)
    docker build cache: 8.1 GB (0.0 GB reclaimable)
    image acme:eeb498c: 0.9 GB (in use)
    image acme:0a2acf0: 0.9 GB
!!  [disk] / (/srv/acme, /var/lib/docker) is nearly full: 96% used, 2.3 GB free of 48.0 GB — a build would fail half-way, and the run log with it
```

It names this app's images only. Other applications' images on the same
server are summed, never listed: removing them is up to those applications.
`metrics` never removes anything.

Since 0.13.6 the first line says **what the server runs the app with**, and
`--json` carries it as `environment`: the `node` on PATH (the one the deploy
builds with), its path and where it comes from (`nvm`, `system`, `volta`,
`fnm`, `asdf`), the package manager, pm2 and the Node each of this app's
processes runs with, Docker (rootless, compose, whether the user is in the
`docker` group), the proxy, the OS, the server's own addresses, what the domain
resolves to, the zero-downtime state (serving colour, `current.sock`, whether
the proxy targets it) and the certificate. All of it in the same call, a few
local `--version` probes: no extra round trip, no agent. Two warnings come with
it: pm2 running the app with another Node than the deploy builds with (pm2 keeps
the interpreter it was started with), and zero-downtime on while the proxy still
targets the TCP port. The public IP is **not** looked up: that would ask a third
party.

```console
    environment: node v24.18.0 (nvm, ubuntu) · pnpm 11.8.0 · pm2 5.4.2 · apache 2.4.58 · Ubuntu 24.04.1 LTS
```

`plan` prints the same line first, before what a run would do.

`plan` and `run` check the same disks before the build: they warn below 8 GB
free or at 90 % used, and stop below 3 GB free or at 95 %. A build that runs out
of disk half-way fails with Docker's least readable error, and the run log
written meanwhile is cut mid-line. To deploy anyway, pass `--skip=disk`.

### `commits`: what changed {#commits}

`commits` lists the commits between two releases, or what a rollback would take
out of production. It only reads: no lock, no fetch.

```sh
node node_modules/@basaltkit/deploy/dist/bin.js commits --from=<sha> --to=<sha>
node node_modules/@basaltkit/deploy/dist/bin.js commits --rollback [--to=<sha>]
```

```console
$ node node_modules/@basaltkit/deploy/dist/bin.js commits --rollback
    commits: 2 would leave (bbbbbbb → aaaaaaa)
    - bbbbbbb Fix rounding in VAT totals (Ana, 2026-10-20T11:40:03Z)
    - 1f3c2d9 Invoices: add due_date column (Ana, 2026-10-20T10:02:41Z)
```

`--rollback` resolves the target exactly as `rollback` does. Each list holds the
whole ancestry, so the commits a merge brought in are listed too (the merge is
marked `[merge]`). Each side is capped at 50 commits, with the true total. When
history diverged, both sides are listed. Commit text is the author's: the
deploy strips control characters and caps its length, and a value of the
`.env` in a commit message is redacted under `--json`.

### Zero-downtime releases {#zero-downtime}

With `pm2({ zeroDowntime: true })` or `compose({ zeroDowntime: true })` (0.13.0, [RFC 0012](https://github.com/basaltkit/basalt/blob/main/docs/rfcs/0012-deploy-zero-downtime.md)),
a release never leaves a gap, and a release that fails its health check never
serves a request.

The proxy targets one path that never changes, `/run/basalt/<app>/current.sock`,
a link the deploy moves. A release starts the colour that is not serving
(`<app>-api-blue` or `<app>-api-green`) on its own socket and checks its health
there. Only then does it move the link, which is atomic. The previous colour
finishes what it was serving for `drainSeconds`, then stops. A health failure
stops the new colour and leaves the old one serving. A verify failure after the
switch moves the link back.

The app needs no change: the preload the deploy already gives pm2 processes
turns the app's `listen(PORT)` into a listen on the colour's socket.

Moving an existing app over takes three steps, with no gap:

1. Set `zeroDowntime: true`. Run `install-plan` and the root command: install
   creates `/run/basalt/<app>` (2770, the app user, the proxy's group, declared to
   `systemd-tmpfiles`) and leaves the proxy on the port.
2. Deploy. The proxy still targets the TCP port, so the current process keeps
   serving; the new release starts on its socket.
3. Run `install-plan` and the root command again: install sees `current.sock` and
   writes the vhost (or Caddy site) with the socket. The next deploy removes the
   old process.

With `apache({ managed: false })`, change the `ProxyPass` lines yourself at
step 3; `basalt-deploy vhost` prints them. Not supported yet:
`caddy({ onDemandTls })`.

With `compose()`, the deploy writes `<state dir>/compose.zero.yml`. In it,
`<service>-blue` and `<service>-green` extend the upstream service of your file:
they publish no port, mount `/run/basalt/<app>`, and get the preload in
`NODE_OPTIONS` (after any the image already sets). The other services are
started with `--no-deps`, so nothing recreates the colour that serves. Your
upstream service is left as it is: it keeps the TCP port during the move, then
stops once the proxy targets the socket. Inside each colour's container the app's
port stays open too, so container healthchecks and calls to `<service>:<port>`
keep working. An image that runs as its own user (`USER app`) gets the socket
directory's group (`group_add`) to create its socket. The upstream service must
not set `container_name`.

### `rollback` and holds {#rollback}

```sh
node node_modules/@basaltkit/deploy/dist/bin.js rollback              # the last healthy release
node node_modules/@basaltkit/deploy/dist/bin.js rollback --to=<sha>   # a release you pick
```

A rollback restores **code only**: the database keeps its migrations, and the
`.env` stays as it is now. The old commit is built and started with the
**current** values. When the release you are leaving also changed a value the
old code depends on — a port, a renamed variable — put the old value back with
`env` before rolling back. A changed pm2 `script` needs nothing: the process is
re-created with the configured script instead of restarting the old command. A manual
rollback refuses a checkout with local edits, and it **holds** the commit it
left. A scheduled `run` will not deploy that commit again until the branch
moves on. To deploy it anyway, deliberately:

```sh
node node_modules/@basaltkit/deploy/dist/bin.js run --unhold
```

With nothing to go back to, the rollback fails:

```console
$ node node_modules/@basaltkit/deploy/dist/bin.js rollback
    error no earlier release to go back to; pass --to=<sha>
```

### One deploy at a time, and exit codes {#exit-codes}

`run`, `env`, `rollback` and `install` take a lock in the state directory. A
second deploy is refused, and the message says who holds the lock. The first
Ctrl-C stops `run` at the end of the current step. From the release on, the
command finishes first.

| Exit code | Meaning |
|---|---|
| `0` | done |
| `1` | failed, or refused (a preflight problem, a held commit, a failed release) |
| `3` | another deploy holds the lock; nothing was done |
| `130` | stopped by a signal (a second signal ends the process at once: `130`/`129`/`143`) |

Useful options: `--skip=fetch,backup,tls,disk`, `--config=<file>`,
`--actor=<name>` (recorded with the release; default `$BASALT_DEPLOY_ACTOR`,
else `$USER`), and, with a [`policy`](/guide/deploy-config#policy),
`--override="<reason>"` and `--yes=<app>`. `--json` switches to machine mode: NDJSON events, used by the UI
and by scripts. Machine mode also gives you detached runs:
`run --json=1 --detach`, `attach <runId> --json --follow`, and
`cancel <runId>`. See the
[package README](https://github.com/basaltkit/basalt/tree/main/packages/deploy#machine-mode-json).

## Deploying from the local UI {#ui}

The UI needs a server that was deployed once from a terminal, as above, and an
SSH account (the app user) that you can already reach with `ssh`.

### Start it {#start-the-ui}

On your machine, never on the server:

```console
$ npx @basaltkit/deploy-ui@0.5.0
basalt-deploy-ui: listening on http://127.0.0.1:53119/ (this machine only)
basalt-deploy-ui: targets in ~/.config/basalt/deploy-targets.json
```

It opens your browser with a one-time code in the URL, valid for 120 seconds.
With `--no-open`, it prints the URL instead. On a machine shared with other
users, use `--pair`: the browser opens without the code, and you type the short
pairing code the terminal shows. Pin an exact version, because this
tool handles your deploy secrets. Other options: `--targets=<file>`,
`--ssh=<absolute path>`, `--idle-minutes=<n>` (default 15). There is no
`--host` and no `--port` option: the UI always listens on `127.0.0.1`, on a port
the OS picks.

The UI stops after 15 idle minutes. An open live log or a running command keeps
it alive. To stop it yourself, use **Quit** on the page or press `Ctrl-C`.
Detached runs go on on the server.

### Add a target {#add-a-target}

A target is one server: an SSH destination and the checkout's directory. In
**Targets**, choose **Add a target**:

![The "Add a target" form: name staging-eu, SSH destination acme-staging-eu (a Host alias), checkout /srv/acme, node on the server set to an nvm path, and the Protected checkbox](/guide/deploy/ui-target-add.png)

| Field | |
|---|---|
| Name | `a-z`, `0-9`, `-`. The UI's key; it is never put in a command. |
| SSH destination | `[user@]host`, or a `Host` alias from your `~/.ssh/config` |
| Port | optional; otherwise your `~/.ssh/config`, else 22 |
| Checkout on the server | the absolute path of the app's checkout |
| node on the server | optional absolute path, [for nvm](#node-path) |
| Config file | optional, relative to the checkout (default `deploy.config.ts`) |
| Protected | deploy and rollback need the target's name typed |

Targets live in your config directory, in
`~/.config/basalt/deploy-targets.json` (`%APPDATA%\basalt\` on Windows),
written `0600`, never in the app repository. The file holds no secret. It
names where your key and the `.env` answers you type are sent, so a commit to a
shared repository must not be able to change it.

Then choose **Check connection**. A working target answers with the deploy
version, the protocol and the server's host name. Under it you see which app
the target really is: the app's name and where its code comes from
(`github.com/acme/app (main)`, from `@basaltkit/deploy` 0.9.0):

![The Targets page: three targets (staging, production marked protected, preview) and a green banner "staging answers: @basaltkit/deploy 0.9.0, protocol 1, host web-1.example.com" with "app acme · git.example.com/acme/app (main)" below it](/guide/deploy/ui-targets.png)

### SSH keys: `~/.ssh/config` {#ssh-config}

The UI runs `ssh` in batch mode: it never asks for a password, a passphrase or
a host-key confirmation. Keys, jump hosts and proxies go in `~/.ssh/config`,
and the target names the alias:

```ssh-config
Host acme-prod
  HostName prod.example.com
  User deploy
  Port 2222
  IdentityFile ~/.ssh/acme_deploy
  IdentitiesOnly yes
```

- **`IdentityFile`** with **`IdentitiesOnly yes`** makes ssh offer only that
  key. Without `IdentitiesOnly`, ssh offers every key in your agent first, and
  a server with a low `MaxAuthTries` can refuse you before it sees the right one.
- **A key with a passphrase** must be in your agent:
  `ssh-add ~/.ssh/acme_deploy` (on macOS, `ssh-add --apple-use-keychain`).
- **Check from a terminal first.** `ssh acme-prod` must work without a prompt.
  The UI does exactly what that command does.

### The first connection: `known_hosts` {#known-hosts}

The UI always passes `StrictHostKeyChecking=yes`, so it refuses a host you have
never verified, whatever your config says (`accept-new` does not apply). Connect
once from a terminal, compare the fingerprint with the server's own
(`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`, run on the server), and
answer `yes`:

```sh
ssh acme-prod true
```

Until you do, **Check connection** shows the `host-key` error:

![A red banner on the Targets page: "this host's key is not in your known_hosts, or it changed [host-key]", with the hint "connect once from a terminal (ssh deploy@192.0.2.30) and check the fingerprint"](/guide/deploy/ui-error-host-key.png)

### `node` under nvm {#node-path}

`ssh host cmd` starts a non-interactive shell, which does not read the files
where nvm, fnm or volta put `node` on `PATH`. If the check reports `no-node`,
ask a login shell on the server where `node` is, and put that path in the
target's **node on the server** field:

```sh
ssh acme-prod 'bash -lc "command -v node"'
# /home/deploy/.nvm/versions/node/v22.11.0/bin/node
```

From `@basaltkit/deploy` 0.5.1 on, the deploy also puts that directory first on
`PATH` for everything it starts (`pnpm`, the app's scripts). Enable the pnpm
your `packageManager` declares in that Node with `corepack enable`.

That covers the app user's commands. Root's commands (`bootstrap`, `install`)
run through `sudo -H npx`, which needs a system Node next to nvm's:

```sh
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs
```

### Status {#ui-status}

**Status** shows what runs on the server now: the current release, the
process, the lock and the last run. It loads once when you choose a target.
Choose **Refresh** to load it again; the UI does not poll.

Behind a proxy (deploy 0.13.5), Status opens with an **Application** card: the
app's address as a link, **Open the app**, and the API, the health check and the
tenants' pattern. The top bar carries the domain as a link on every screen, and
a successful run ends with a button that opens the app. Links open in a new tab;
the UI only turns `https://` addresses with a plain host name into links.

![The Status page for staging, with the source git.example.com/acme/app (main) in the top bar: current release b7e4c19d2a0f (healthy, deployed by alice via ui, migration 20261010_add_invoices), process pm2 acme-api running, lock free, last run exit 0](/guide/deploy/ui-status.png)

The bar at the top always shows where you are: the target, its SSH destination
and checkout, and, once the server answered, its host name, the deploy version,
the app and its source (the remote's address without credentials, and the
branch).

#### When the server's deploy is older {#older-deploy}

The page uses features from recent `@basaltkit/deploy` versions: the commit
lists (0.8.0), the app's source (0.9.0) and the [Server screen](#ui-server) (0.12.0). When the server runs an older one,
the deploy version in the bar turns amber, and **Status** and **Check
connection** say what is missing and how to update:

![The Status page with an amber notice: "This server runs @basaltkit/deploy 0.6.0; this page uses features up to 0.9.0", the features that are missing, the command pnpm add -D @basaltkit/deploy@^0.9.0, and that the first deploy still runs 0.6.0](/guide/deploy/ui-status-behind.png)

The server always runs the version **the app's lockfile pins**, never the
newest on npm. So, in the app's repository, run `pnpm add -D
@basaltkit/deploy@^0.9.0`, then commit and push. Then deploy once: that
deploy still runs the old version, and its `pnpm install --frozen-lockfile`
installs the new one. From the next command on, the server runs it. Nothing
is blocked meanwhile: a missing feature is just not shown.

### Server {#ui-server}

**Server** runs [`metrics`](#metrics) on the server: the disks against the
thresholds a deploy uses, memory and swap, the load, and Docker (images, build
cache, volumes, this app's images and which ones run), and since 0.13.6 the
**Environment** card: Node and where it comes from (nvm or the system), the
tools, the OS, the addresses, what the domain resolves to (and whether it is this
server), zero-downtime and the certificate. It loads when you open the screen;
choose **Refresh** to read it again.

The page never removes anything. Under Docker it prints the commands that free
space (`docker builder prune`, and `docker rmi` for this app's images that do not
run) for you to run on the server. The deploy keeps the images of the last
releases (`runtime.keepImages`) so a rollback needs no build: removing one makes
that rollback rebuild. A server whose deploy is older than 0.12 says so, with
the release that brings the command.

### Fleet {#ui-fleet}

A **fleet** is several targets of one app deployed together: two API servers
behind a load balancer, or one server per region (deploy-ui, [RFC 0013](https://github.com/basaltkit/basalt/blob/main/docs/rfcs/0013-deploy-fleet.md)).
Declare it in the targets file:

```json
"fleets": [{ "name": "prod", "targets": ["prod-1", "prod-2", "prod-3"], "batch": 1, "protected": true }]
```

**Fleet → Deploy fleet…** first runs `plan` on every server. Nothing is deployed
anywhere unless every plan is clean, asks no question, and (with
`policy.approval`) has an approved request. Then it deploys `batch` servers at a
time, follows each run to its end, and stops at the first failure: the servers
after it are not touched. Each server keeps its own health check and rollback;
the ones already deployed keep the new release. **Stop after this batch** lets
the running batch finish and starts nothing new.

### Delivery {#ui-delivery}

**Delivery** runs [`audit`](#audit) on the server (deploy 0.13.0) and shows:

- whether the audit log's chain holds, and its head;
- the four [DORA](https://dora.dev/guides/dora-metrics-four-keys/) metrics over
  the last 30 or 90 days, each with its 2023 performance tier:
  - **deployment frequency**: runs that reached production, per week;
  - **lead time for changes**: the median time from commit to release (runs
    from 0.13.0 on record it);
  - **change failure rate**: the share of those runs rolled back, by the deploy
    or by hand;
  - **time to restore**: from that release to the healthy one that replaced it;
- the latest entries: who, from where, which SSH key, any policy override.

**Download CSV** saves the entries the page has (the last 500). For the whole
log, run `audit --format=csv` on the server. The page computes the metrics
itself: the server stores nothing for them.

### Plan & deploy {#plan-and-deploy}

**Plan & deploy → Run plan** runs `plan` on the server. Nothing changes there.
Findings come first, each with its check ID and a fix. An error blocks the
deploy until you fix it on the server and choose **Plan again**:

![Plan with a blocking finding: "ERROR [git] tracked files are modified on the server: M src/app.ts", fix "git stash (or commit them where they belong)", and a C8 certificate warning](/guide/deploy/ui-plan-blocking.png)

With no error, the page shows the plan and the form for what the run will ask:

![Plan & deploy: one C8 warning about the certificate expiry with the fix "certbot renew", the three commits that will go out (b7e4c19 → e31d0a7), the list of what a run would do (fetch, env, build, validate, backup, migrate, release, health), and the form "What the run will ask"](/guide/deploy/ui-plan.png)

**What will go out** lists the commits the run would deploy, newest first, with
author and date. A merge is marked, and the commits it brings in are listed with
it. If the branch was rewritten on the remote, the card warns that a run would
refuse it and lists the commits that only the server has. If the list cannot be
read, the card says why, and **Deploy…** still works.

With a [`policy`](/guide/deploy-config#policy) (deploy 0.13.0): when only the
policy blocks (a freeze, the window, the checks, the signature), the page says
so and offers a **reason to override the policy** field. **Deploy…** is enabled
once the reason has 10 characters, and the reason is recorded with the release.
With `confirm: true`, the confirmation dialog asks you to type the app name.

![What will go out: 57 commits from d4d4d4d to e8e8e8e, newest first: a merge of pull request #218, three commits by Ana Silva and renovate[bot], a long subject cut with an ellipsis, and "+ 52 older commits not shown — the server sends at most 50 per list"](/guide/deploy/ui-plan-commits.png)

### The `.env` form {#env-form}

The questions come from `env.ask` in `deploy.config.ts`. Secret answers are
password fields. They are sent once, over your ssh, to the deploy on the server,
and the fields are emptied after sending. The UI never stores them.

![The "What the run will ask" form: a PayCo token secret field, a Region choice, an optional Support address with a default, an Advanced section, and the buttons "Write .env only…" and "Deploy…"](/guide/deploy/ui-env-form.png)

- **Write .env only…** runs `env`: the `.env` and the dedicated infra, with
  nothing built or restarted. Use it for a first setup.
- **Advanced → Attended** runs the deploy attached to the page: it stops at its
  next step if the page closes or the UI quits. By default a run is
  **detached**, so a closed laptop lid does not stop it.
- When a commit is held, a **Deploy anyway** checkbox appears. It is
  `run --unhold`.

### Confirm {#confirm}

**Deploy…** opens a confirmation that repeats the destination, the checkout,
the server's host name and the app. It says so when the run will migrate the
database. The focus starts on **Cancel**, never on the destructive button:

![The confirmation dialog "Deploy to staging?" showing deploy@staging.example.com · /srv/acme · host web-1.example.com · app acme, "This will migrate the database.", and the buttons Cancel and Deploy](/guide/deploy/ui-dialog-deploy.png)

If the targets file changed after the dialog opened, the UI sends nothing and
shows the new values.

### The live run {#live-run}

The run page shows the steps with their timings and the live log. Build and
migration output is tagged with its source (`[pnpm]`, `[prisma]`, `[vite]`).
The log follows its newest line while you are at the bottom; scroll up to read
and it stays put, with **↓ Latest lines** to go back and follow again:

![A live run at the backup step: lock, preflight, fetch, env, infra, build and validate done with timings; the log shows the fetch b7e4c19 → e31d0a7, the build output and the pg_dump to /var/lib/basalt/acme/backups, and a C8 warning sits under Findings](/guide/deploy/ui-run-live.png)

When it ends, the page shows the release, its URL and its migrations:

![The finished run: "Release e31d0a7c4b9f: ok", https://acme.example.com, migrations 20261011_add_refunds, "Finished: exit 0", all thirteen steps done](/guide/deploy/ui-run-finished.png)

### Re-attach and cancel {#reattach-cancel}

- **A dropped connection** re-attaches by itself, from the next event, without a
  gap or a duplicate line.
- **Stop watching** leaves the run going on the server. **Re-attach** follows it
  again, and **Show from the start** replays the whole log.
- **From another session** (a new tab, after a restart of the UI, or from a
  colleague's terminal), **Status** shows the **Active run** with an
  **Attach** button, and the **Last run** with **Show its log**.
- **Opening the UI while a deploy runs** (you closed its terminal, or the page)
  watches that run again at once, from the start. **Run** offers it too, and a
  plan or run refused because another deploy holds the lock has **Watch that
  run**.
- **Cancel…** asks the deploy to stop at the next step boundary before the
  migration. From the migration on, the deploy finishes first.
  **Cancel again (stop now)…** opens a second, separate confirmation: it ends
  the deploy mid-step, a migration may be left half-applied, and the log holds
  the restore command for the pre-deploy dump. The server decides which cancel
  it is, so a cancel already sent from a terminal counts.
- **A deploy started by hand** (`run`, `env` or `rollback` in a terminal, by
  cron or in CI) writes the same run log as the UI's own runs, from deploy
  0.13.2. The UI follows it like any other: **Active run**, **Attach**,
  **Show its log**. The log holds what the deploy reports (steps, lines,
  findings, the result) and, from 0.13.4, a tool's streamed output (a build,
  `docker compose up`), with the `.env`'s values redacted. That output is shown
  on the terminal as it comes; the tools see a pipe, not a terminal, so Docker
  prints its plain progress rather than the animated one.

### History and rollback {#history}

**History** lists the last 10 releases the server recorded: the commit and its
subject, status, actor, how it ran (`ui`, `ssh`, …), the client address, the
migrations and the dump taken before them. The arrow on a row opens the commits
that release brought in compared with the one before it. They are read once
from the server and kept for the session.

![History: four releases with their commit subjects; the newest is open and shows the three commits it brought in, a merge of pull request #212 among them; below, the Roll back card with "Back to: the last healthy release (the deploy decides)", Preview changes and Roll back…](/guide/deploy/ui-history.png)

**Roll back** goes to the last healthy release, or to one you pick under **Back
to**. As in the terminal, it restores code only and holds the commit it leaves.
**Preview changes** lists the commits that would leave production. **Roll
back…** reads that list again, right then, and shows it in the confirmation:

![The rollback confirmation: "Back to the last healthy release — c3c3c3c now", a red "Leaves production 3" list with three invoice commits, and "The commit it leaves is held until the branch moves on"](/guide/deploy/ui-dialog-rollback-commits.png)

The page sends the same request as without the preview: with **the last
healthy release**, the deploy still chooses the target when it runs. If it
chooses another commit than the one previewed (a deploy landed in between), the
run says so. A preview that fails never blocks the rollback. The rollback runs
detached, and the page opens its live log.

### Protected targets {#protected}

Mark production **Protected**. The top bar then shows a red strip and a
**PROTECTED** badge on every page. Status shows the hold banner, an active run
from someone else, and the lock it holds:

![Status of the protected production target: red PROTECTED badge in the top bar, a held-commit banner "Commit 4c8e2a6f0b3d is held since 2026-10-07 by bob, rolled back to 9a1f3c7", an active run by bob with an Attach button, and the lock held by pid 5100](/guide/deploy/ui-status-protected.png)

Deploy, **Write .env only** and rollback on a protected target require the
target's name typed in the dialog. The button stays disabled until the name
matches:

![The dialog "Roll back production?" with the PROTECTED badge, "Back to the last healthy release — 9a1f3c7 now.", the one commit that leaves production, and the name only partly typed, so the Roll back button is still disabled](/guide/deploy/ui-dialog-rollback-protected.png)

### Language {#language}

The page speaks English and Portuguese. Before a session it follows your
browser's language (`pt-AO`, `pt-PT`, `pt-BR` → Portuguese; anything else →
English). The switcher at the foot of the sidebar changes every screen at
once, and the choice is kept as `"locale"` in your targets file for the next
start. Dates follow your browser's variant of the language.

Only the page's own words are translated. What the server's
`@basaltkit/deploy` prints — step titles, log lines, findings, its errors — is
shown exactly as it came, and so is any refusal of the local server the page
does not know.

![The Status screen in Portuguese: "Release actual", "Processo", "Lock" and "Última execução", with the language switcher set to Português at the foot of the sidebar](/guide/deploy/ui-status-pt.png)

### On a phone or a narrow window {#narrow}

The layout folds into one column: the navigation becomes tabs and the target
bar wraps.

<img src="/guide/deploy/ui-phone.png" alt="The deploy UI at phone width: the target selector and tabs at the top, the run page with Cancel… and Stop watching, and the steps list at the backup step" width="320">

## Troubleshooting {#troubleshooting}

Connection errors show a short code in brackets. The UI never tries to fix
them itself; each one maps to something you do from a terminal.

| The UI says | Code | Do |
|---|---|---|
| the server refused your SSH key | `auth` | Is the key in your agent (`ssh-add -l`)? Does `ssh <destination>` work from a terminal? Set `IdentityFile` and `IdentitiesOnly yes` ([SSH keys](#ssh-config)). |
| your SSH key needs its passphrase, and ssh runs here in batch mode | `passphrase` | Add the key to your agent: `ssh-add`. |
| this host's key is not in your known_hosts, or it changed | `host-key` | Connect once from a terminal and check the fingerprint ([known_hosts](#known-hosts)). If the key changed and you did not expect it, stop and find out why. |
| node was not found on the server for a non-interactive shell | `no-node` | Set the target's **node on the server** to an absolute path ([nvm](#node-path)). |
| the checkout has no installed @basaltkit/deploy | `no-deploy` | Run `pnpm install` in the checkout once from a terminal. |
| the target's dir does not exist on the server | `no-dir` | Check the target's checkout path. |
| the host name does not resolve | `resolve` | Check the SSH destination, or the `Host` alias in `~/.ssh/config`. |
| the connection timed out / was refused | `timeout` / `refused` | Is the server up, and is sshd listening on that port? |
| no protocol output from the server | | Does the account have a POSIX login shell (`sh`, `bash`, `zsh`)? Is `@basaltkit/deploy` recent enough to have `--json`? |

These come from the deploy's own preflight, and appear as findings in the plan
and in a run's log:

| Finding | Meaning | Fix |
|---|---|---|
| `[state-dir]` `/var/lib/basalt/<app>` is missing or not reachable by this user | The deploy's state (release history, lock, dumps) stays in the checkout. | Run `install-plan`, then the root command it prints. `install` makes the directory the user's own (`0700`) and its parent enterable. |
| `[dumps]` database dumps go to … inside the checkout, and git does not ignore them | A dump of the whole database could be committed. | Add `/.basalt/` to `.gitignore`, or run `install` once, so dumps go to `/var/lib/basalt/<app>/backups`. |
| `[dumps]` … inside the Docker build context | A `COPY . .` would put them in the image. | Add `.basalt` to `.dockerignore`, or run `install` once. |
| `[dumps]` dump(s) left in `backups/predeploy` (the old place) | Nothing prunes them any more. | Move them next to the new ones, or delete them. |
| `[C9]` node is not on PATH / older than `engines.node` | The toolchain the deploy will call is missing or too old. | Set the target's `node` path, or install the Node `engines.node` asks for. |
| `[C9]` pnpm is not on PATH, or another major than `packageManager` declares | | `corepack enable`. It then runs the declared version. |
| `[C9]` pm2 / docker compose is not available to this user | | `npm i -g pm2` as the app user, then `pm2 startup`; for compose, check Docker and the user's `docker` group. |
| `[disk]` … is nearly full / is getting full | Below 3 GB free (or at 95 %) a build would fail half-way; below 8 GB (or at 90 %) the next deploys may not fit. | Free space on the server: see [`metrics`](#metrics) or the [Server screen](#ui-server). `--skip=disk` deploys anyway. |

Findings of the controls ([concepts](/guide/deploy-operations)):

| Finding | Meaning | Fix |
|---|---|---|
| `[policy.window]` outside the deploy window | `policy.windows` allows no deploy now. | Deploy inside the window, or `--override="<why>"` (in the UI: the reason field). |
| `[policy.freeze]` deploys are frozen until … | A `policy.freeze` period is on. | Wait, or `--override="<why>"`. |
| `[policy.checks]` / `[policy.signed]` | The incoming commit is not green on GitHub, or not signed by an allowed key. | Fix the commit; or `--override="<why>"`. |
| `[policy.confirm]` | The run needs the app's name typed. | At a terminal, type it; otherwise `--yes=<app>`. |
| `[policy.approval]` | No approved request for this commit. | `basalt-deploy request`, then someone else `approve <id>`. `--override` does not help. |
| `[zero-downtime]` `/run/basalt/<app>` does not exist | `zeroDowntime` is on, and install has not made the socket directory. | `install-plan`, then the root command. |
| `[zero-downtime]` … sets `container_name` | Two colours cannot share one container name. | Remove `container_name` from the upstream service. |
| `the proxy still targets the TCP port` (warning) | The release listens on the socket, the proxy still on the port. | Move the proxy to `current.sock` ([moving over](/guide/deploy-operations#zero-move)). |
| `SIGHUP: stopping after this step` in a run log | The terminal or SSH session that started the run closed. | Start long deploys from the UI, or in `tmux` ([watching](/guide/deploy-operations#watching)). |

A held commit (`run` refused with `held`) is not an error to fix: push a fix (the
hold ends when the branch moves on), or use **Deploy anyway** (`--unhold`). An
exit code `3` (`locked`) means another deploy is running. Its holder is on the
Status page.

`run log damaged at line N` when you watch a run means its log could not be
replayed past that line. It is almost always a disk that filled up while the run
was writing. The message says how the run ended (`the run ended with exit code
…`), and **Status** has its release. Free space before the next deploy.

## Security: what the UI can and cannot do {#security}

**It can** do what your SSH account can do on the server, as the app user:
`status`, `plan`, `env`, `run`, `attach`, `cancel` and `rollback`, each as one
`ssh` invocation of the app's own lockfile-pinned
`node node_modules/@basaltkit/deploy/dist/bin.js <command> --json=1 --via=ui`.

**It cannot:**

- **run root's commands**, or code-writing ones. `install`, `bootstrap` and
  `init` are not reachable from the UI.
- **be reached from another machine.** It listens on `127.0.0.1` and a port
  the OS picks, never `0.0.0.0` or `localhost`, and nothing ever listens on the
  server.
- **be driven by another web page.** It accepts one browser session: a one-time
  launch code, exchanged for a token kept in that tab, not a cookie. Every
  request is checked for the exact `Host`, `Origin` and token, and the UI never
  sends CORS headers. The CSP is strict and framing is denied.
- **weaken your ssh.** It always passes `BatchMode=yes`,
  `StrictHostKeyChecking=yes` and `ForwardAgent=no`, with argv only and `--`
  before the destination.
- **keep your secrets.** They travel browser → loopback → `ssh` stdin, never in
  argv, the environment, a file, a log or the URL. The deploy redacts them from
  every event it writes on the server.
- **trust server output.** Every line is validated and rendered as text only,
  so a build that prints a fake event shows up as a plain log line.

Its limits: on a machine shared with other users, the launch code is visible
in the browser opener's arguments for an instant. A claim by anyone else makes
your tab fail loudly, and the terminal says so; `--pair` removes that window.
When the terminal says the UI
stopped, close the tab. The full threat model is in
[RFC 0009](https://github.com/basaltkit/basalt/blob/main/docs/rfcs/0009-deploy-local-ui.md).

### Who runs what: the trust boundary {#trust-boundary}

| Who | Runs | Can change |
|---|---|---|
| the app user | `env`, `run`, `rollback`, `plan`, `status`, `install-plan`; the app itself | the checkout (`deploy.config.ts`, `node_modules`, every file), its `.env`, the state directory |
| root | `bootstrap`, `install`, from a copy of the tool that root owns | everything |

Root never runs the app user's code. `install` reads the data-only install
plan and validates every field again. As root, `install` and `bootstrap` refuse
to run from files another user can change (the checkout, a user's npm cache, a
per-user Node). The app user's commands refuse to run as root.

## See also {#see-also}

- [Going to Production](/guide/production): the checklist, and
  [Build & ship](/guide/production#build-ship) for the Dockerfile route.
- [PostgreSQL backups](/guide/backup): scheduled backups beyond the pre-migration dump.
- [`deploy.config.ts` reference](/guide/deploy-config): every option, its
  default and an example.
- `@basaltkit/deploy` and `@basaltkit/deploy-ui` READMEs: Docker Compose apps,
  external infra and hooks in depth.
- RFCs [0006](https://github.com/basaltkit/basalt/blob/main/docs/rfcs/0006-basalt-deploy.md)
  (the pipeline), [0008](https://github.com/basaltkit/basalt/blob/main/docs/rfcs/0008-deploy-machine-protocol.md)
  (machine mode), [0009](https://github.com/basaltkit/basalt/blob/main/docs/rfcs/0009-deploy-local-ui.md)
  (the UI) and [0010](https://github.com/basaltkit/basalt/blob/main/docs/rfcs/0010-deploy-seaweedfs.md)
  (SeaweedFS in place of MinIO).
