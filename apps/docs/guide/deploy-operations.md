# Production operations: the concepts

[Deploying to a server](/guide/deploy) is the manual: every command and screen.
[deploy.config.ts reference](/guide/deploy-config) lists every option. This page
explains the ideas behind them: what protects a release, how a deploy with no gap
works, and what to do when something goes wrong on a real server. Each section
links to the reference for the details.

Everything here is `@basaltkit/deploy` 0.13 and `@basaltkit/deploy-ui` 0.7 or
later. Every feature is off until you configure it, except the dump check
before a migration (`backup.verify`).

## Who runs what {#who-runs-what}

Three places are involved, and each has its own job:

| Where | Who | Does |
|---|---|---|
| Your machine | you, in the browser | The deploy UI. It listens on `127.0.0.1` only and drives the server over **your** `ssh`, as the app user. It stores no secrets. |
| The server, as the app user | `basalt-deploy run`, `plan`, … | Every deploy: fetch, `.env`, build, backup, migrate, release, health check, record. Never root. |
| The server, as root, once | `basalt-deploy install` | What needs root: the state directory, the proxy files, the socket directory. Run from a copy root owns, with a pinned version. |

The deploy keeps its own files in the **state directory**,
`/var/lib/basalt/<app>/` (0700, the app user's). Nothing in it is committed:

| File | What it is |
|---|---|
| `releases.json` | The last 100 releases: commit, status, who, from where, migrations, the dump. |
| `audit.log` | Every release, hold, approval and drill, forever, hash-chained ([below](#proof)). |
| `deploy.lock` | Who holds the deploy right now, with the run's id. |
| `runs/<runId>.ndjson` | The full log of each run, in the `--json` format the UI reads. |
| `backups/` | The dumps taken before migrations. |
| `deploy.env` | **The deploy's own secrets**: the Slack URL, the S3 keys for off-site copies, a GitHub token. The app never reads it. |
| `compose.zero.yml` | With compose zero-downtime: the generated colours ([below](#zero-downtime)). |

`deploy.config.ts` is committed and never holds a secret. Where an option needs
one, it names a **key** of `deploy.env` (`url: 'SLACK_DEPLOY_WEBHOOK'`) instead
of the value. The deploy reads that key from `deploy.env`, then from its own
environment (CI).

## One release, step by step {#a-release}

A `run` is a fixed sequence. Each step is a point where a problem stops the
release before it reaches users:

1. **lock**: one deploy at a time per app. A lock whose process is gone (a
   closed terminal, a lost SSH session) is taken over by the next deploy.
2. **preflight**: the checkout, the `.env`, the ports, the proxy files, TLS,
   disk space, and the [policies](#control) that depend on the time
   (freeze, window). Nothing has changed yet.
3. **fetch**: the branch's tip is fetched. The policies on the commit
   (green on CI, signed, approved) are checked **before the merge**, so a refused
   commit never reaches the checkout.
4. **env, infra, build**: the `.env`, the dedicated services, the images or the
   build.
5. **backup**: `pg_dump` before a migration, **read back** with `pg_restore
   --list`, and copied off the server when `backup.offsite` is set ([backups](#backups)).
6. **migrate**: from here on the code is not put back by a failure: a migration
   does not undo itself.
7. **release** and **health**: the new release starts and must answer its health
   check. With [zero-downtime](#zero-downtime), it does so before it gets any
   traffic.
8. **verify**: the URLs and logs you declared. A failure rolls back.
9. **record**: `releases.json`, `audit.log`, syslog, notifications.

A failure before the release puts the code back and changes nothing users
see. A failure after it rolls back to the previous release, unless a migration
is marked `destructive`.

## Releases with no gap {#zero-downtime}

Without it, `pm2 restart` and `docker compose up -d` stop the old process before
the new one answers: a few seconds of `502`. And a release that fails its health
check has already taken the traffic down before it is rolled back.

### The idea: a link the proxy follows {#zero-idea}

```
Apache / Caddy ──▶ /run/basalt/<app>/current.sock ──link──▶ blue.sock  ◀── release A
                                                            green.sock ◀── release B
```

- The app runs in **two colours**, each listening on its own unix socket in
  `/run/basalt/<app>/`.
- The proxy targets **one path that never changes**, `current.sock`, a symbolic
  link. Root writes the proxy once. After that, the deploy only moves the link,
  which needs no privilege.
- A release starts the colour that is **not** serving, checks its health **on its
  own socket**, and only then moves the link. The move is atomic: a new link, then
  `rename(2)` over the old one. Every request sees the old target or the new one.
- The old colour gets `drainSeconds` (10 by default) to finish what it was
  serving, then stops.

What it changes when something fails:

| What fails | What users see |
|---|---|
| The new colour does not start, or fails its health check | Nothing. The link never moved; the old colour kept serving. |
| `verify` fails after the switch | The link moves back first: a rollback in one `rename`. |
| The server reboots | `/run` is empty again. Each app recreates its socket, and `current.sock` is pointed at the colour that comes up. |

The app needs **no code change**. The deploy gives the process a small preload
(through `NODE_OPTIONS`) that turns the app's `listen(PORT)` into a listen on its
colour's socket.

### pm2 and compose {#zero-runtimes}

- **pm2**: two processes, `<app>-api-blue` and `<app>-api-green`.
- **compose**: the deploy writes `compose.zero.yml`, in which
  `<service>-blue` and `<service>-green` *extend* your upstream service. Three
  details matter on real images:
  - **The port stays open inside each container.** Each colour is its own
    container, so there is no clash. Container healthchecks
    (`fetch('http://127.0.0.1:3000/readyz')`) and calls between services
    (`api:3000`) keep working.
  - **An image that runs as its own user** (`USER app`, on rootful Docker) gets
    the socket directory's group (`group_add`), so it can create its socket. The
    directory is `2770`, the app user and the proxy's group (`www-data` for
    Apache, `caddy` for Caddy).
  - **Your service is not disabled.** It keeps serving the TCP port while you
    move over, and stops once the proxy targets the socket. Disabling it with a
    profile would break every `depends_on` that names it.

### Moving an existing app over {#zero-move}

Three steps, and users never see a gap:

1. Set `zeroDowntime: true`, then `install-plan` and the root command. Install
   creates `/run/basalt/<app>` and declares it to `systemd-tmpfiles`, so it is
   made again at every boot. The proxy stays on the port.
2. Deploy. The current process keeps serving the port. The new colour starts on
   its socket, and `current.sock` appears.
3. Point the proxy at the socket. A managed proxy: `install-plan` and the root
   command again. An **unmanaged Apache vhost** (`managed: false`): change its
   API lines yourself (`basalt-deploy vhost` prints them):

   ```apache
   ProxyPass "/api/" "unix:/run/basalt/<app>/current.sock|http://localhost/" disablereuse=on
   ProxyPassReverse "/api/" "http://localhost/"
   ```

   Then `apachectl configtest && systemctl reload apache2`. A reload drops no
   connection. Before reloading, check that the proxy's user can reach the
   socket: `sudo -u www-data curl --unix-socket /run/basalt/<app>/current.sock
   http://localhost/health`.

The next deploy sees the proxy on the socket and stops the old process. From
then on, every release has no gap.

`disablereuse=on` makes Apache open a new connection per request on the socket.
Without it, Apache would keep sending requests to the old colour over connections
it already has open.

## Control: who may deploy what, and when {#control}

`policy` in `deploy.config.ts` holds the rules. Each one is a
preflight error with a `policy.*` id; a refusal changes nothing.

| Rule | Use it when |
|---|---|
| `windows` | Deploys should happen when people are there to watch: `Mon–Thu, 09:00–17:00` in your time zone. |
| `freeze` | A period with no deploys at all: a release, a migration of the business, the holidays. |
| `requireChecks` | Only a commit that is green on GitHub may go out. |
| `requireSigned` | Only a commit signed by a known key may go out. |
| `confirm` | Production: every run asks to type the app's name. |
| `approval` | Two people: one requests, someone else approves ([below](#approval)). |

**`--override="<reason>"`** lets a refused run through `windows`, `freeze`,
`requireChecks` and `requireSigned`. The reason, at least 10 characters, is
recorded on the release and sent in the notifications: going around a rule is
always visible. It never replaces `confirm` or an approval. A rollback is never
stopped by `windows` or `freeze`: restoring service is not a change.

In the UI, a plan that only the policy blocks shows a **reason** field. **Deploy…**
is enabled once the reason is long enough.

### Two-person approval {#approval}

1. Someone runs `basalt-deploy request` (or **Request approval** in the UI). The
   deploy fetches and **pins the exact commit**.
2. Someone else runs `approve <id>` (or **Approve** in their own UI). The server
   refuses an approval from the requester.
3. The next `run` deploys exactly that commit, once, before `expiresHours`.

People are told apart by the **SSH key** that opened their session when sshd
exposes it ([below](#proof)). Without it, only by their declared name, which
anyone can choose.

## Proof: what happened, and who did it {#proof}

- **The SSH key that deployed.** With `ExposeAuthInfo yes` in
  `/etc/ssh/sshd_config`, the deploy records the fingerprint of the key that
  opened the session (`SHA256:…`, what `ssh-keygen -lf` prints). The actor name
  is self-declared. The key is the identity the server can check.
- **`audit.log`, hash-chained.** One line per release, hold, request, approval
  and drill, forever. Each line carries its own SHA-256 and the previous line's,
  so an edited, removed or reordered line shows: `basalt-deploy audit --verify`
  names it. `--format=csv` exports it for an auditor.
- **An anchor off the server.** Someone who controls the server could rewrite
  the whole file and recompute every hash. With `audit: { syslog: true }`, each
  release also writes a syslog line ending in `chain=<16 hex>`, the head of the
  log at that moment. Ship syslog elsewhere and a rewritten log no longer matches
  it.
- **Delivery (DORA).** The UI's **Delivery** screen reads the audit log and
  computes the four DORA metrics: deploys per week, lead time from commit to
  release, the share of releases rolled back, and time to restore. Nothing extra
  is stored for them.

## Backups you can trust {#backups}

A dump that was never restored is a hope, not a backup. Three layers:

1. **Verify** (on by default): every dump is read back with `pg_restore --list`
   where it was made, before the migration. A cut or corrupt dump stops the
   deploy before it can matter.
2. **Off-site** (`backup.offsite`): each dump is copied to any S3 API. The keys
   are in `deploy.env`, and the upload streams the file. A refused upload stops
   the deploy, unless `required: false`.
3. **Drill** (`basalt-deploy restore-drill`): the newest dump is restored into a
   scratch database next to the real one, its tables counted, the scratch
   database dropped. The real database is never touched. Run it from cron: the
   audit log keeps every drill, pass or fail.

## Notifications {#notifications}

`notify` sends Slack, Teams or a signed webhook a message when a run starts and
when each release ends. The URL is a credential, so it lives in `deploy.env`. A
notification never fails a deploy. `basalt-deploy notify` sends a test.

## Many servers {#fleets}

A **fleet** is several targets of one app, defined in the deploy UI's targets
file. **Deploy fleet…** plans every server first; nothing is deployed anywhere
unless every plan is clean. Then it deploys a batch at a time and stops at the
first failure. Each server keeps its own health check and rollback.

## Watching a deploy {#watching}

Every deploy writes its run log with an id in the lock, whether you start it from
the UI, from a terminal, from cron or from CI. The UI follows any of them:
**Status → Active run → Attach**. The log follows its newest line while you are
at its bottom.

- **From the UI**, a deploy runs **detached** on the server: closing the browser,
  or losing the connection, does not stop it.
- **From a terminal**, a deploy belongs to that SSH session. When the session
  drops, the deploy gets `SIGHUP`, stops at the end of its current step and puts
  the code back. A long build (three images can take 40 minutes) makes this
  likely. Start long deploys from the UI, or inside `tmux`.

The run log redacts the `.env`'s secrets. The app's own name is never redacted,
even when a key holds it. Give such a key a value of its own: an S3 access key
equal to the app name is no secret.

## Upgrading the deploy itself {#upgrading}

The deploy that **runs** is the one installed in the checkout's `node_modules`.
A run installs the new version during its build, so the version in
`package.json` takes effect from the **next** run. When a fix is in the preflight
itself, install it by hand first:

```bash
git pull --ff-only && pnpm install --frozen-lockfile
```

Root's commands (`install`, `bootstrap`) never use the checkout's copy. They run
the exact version `install-plan` prints.

## Lessons from the first real server {#lessons}

These came from moving a real app (a compose app behind an unmanaged Apache) to
everything above:

- **Disk.** Each release of a three-image app took about 2.7 GB. The deploy
  keeps the images of the last `keepImages` healthy releases for rollbacks, and
  removes older ones itself. Below 8 GB free it warns, below 3 GB it refuses:
  `docker builder prune` and removing images of old releases free the room.
- **A short secret is not redacted.** Values under 6 characters cannot be
  matched safely, and the deploy says so (`secret-short`). Use long generated
  values.
- **nvm.** The deploy runs with the node that started it. The UI target's
  **node on the server** must point at the same one ([nvm](/guide/deploy#node-path)).
- **A stale lock is not an emergency.** `status` says when the holder is gone,
  and the next deploy takes the lock over.
