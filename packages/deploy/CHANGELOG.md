# @basaltkit/deploy

## 0.17.0

### Minor Changes

- 55b98cf: A release or rollback re-creates a pm2 process started for another script (BK-022): pm2 keeps the command a process was created with, so after `runtime.pm2.script` changed, `restart --update-env` kept running the old one. The process's `args` from `pm2 jlist` are compared with `run <script>`; when pm2 does not report them, a restart stays the rule. The rollback docs now say the `.env` is not rolled back.

## 0.16.0

### Minor Changes

- b1d3222: SmartLand deploy gaps:
  
  - `pm2({ processes: [{ name, script, port, health? }] })` (BK-019) runs more Node servers of the checkout, such as a Next frontend beside the API, each as `<app>-<name>` with its own `PORT`. Every release and rollback restarts them all, and the health step checks each one's `health` path (default `/`, `false` skips). Not with `zeroDowntime` yet.
  - C1 checks every process's port, and the vhosts of `apache({ managed: false })` may proxy to any of them (BK-021).
  - Typing (BK-020): an untyped `dockerInfra()`/`external()` inside an untyped `defineDeploy()` no longer fails with TS2322 under an app's strict tsconfig, and the new `PrefixedEnv<typeof env, 'PREFIX', fallback>` names the `.env` keys of an env that `defineEnv` reads under a prefix.

## 0.15.0

### Minor Changes

- 1fcb5c2: The app apart from the deploy (BK-U25).
  
  - `env.privileged: { keys, file? }`: keys written to a second file (default `<stateDir>/privileged.env`, 0600), never to the `.env` the app is given. The deploy reads both and joins them in memory for the roles, the migrations, the pre-migration dump and the restore drill. A privileged key still in the `.env` is moved on the next `env` or `run`, with a backup of both files. C13 stops a deploy whose privileged file is inside the checkout (before `install`, the default one is).
  - `pm2({ user })`: the app runs as its own system user, under that user's pm2, driven with `sudo -n -u <user>`; the `.env` goes to its group, 0640. `install` creates the user when missing, adds the deploy user to its group and writes `/etc/sudoers.d/basalt-<app>` (one line, checked by `visudo`). C14 checks on every preflight that the app user reads the checkout and the `.env` and can neither write the checkout nor read the privileged file. The port check (C1) recognises the app user's listener, which `ss -p` does not name for the deploy user. Not combined with `zeroDowntime` yet.

## 0.14.0

### Minor Changes

- 12e1a6b: - Security headers on the managed Apache vhost (BK-U19): `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` and `Referrer-Policy: strict-origin-when-cross-origin`, as `Header setifempty` so the API's own headers win. `apache({ headers })` adds (a CSP), changes or (`false`) drops them; names and values are validated in the config and again by root. No free-form Apache lines: they would be root-equivalent. An installed vhost shows a diff on the next deploy until `install` rewrites it.
  - `migrate.central: { config: 'prisma/prisma.config.ts' }` runs `prisma migrate deploy --config <file>` (BK-U03), for two planes where the root config only drives `prisma generate`.

## 0.13.7

### Patch Changes

- 5ad9eed: An app in a workspace subfolder (`apps/api`, lockfile at the repository root) deploys cleanly. A root lockfile the package manager rewrote during the deploy was never put back (the `git status` pathspec was relative to the app's folder), so the next deploy stopped on its dirty check; it is now restored with root-relative pathspecs. The package manager is detected from the root lockfile too, and the lockfile check (C11) reads it instead of passing in silence.

## 0.13.6

### Patch Changes

- bc47ac5: The server's environment, as Forge shows it. `metrics` (and `--json` as `environment`) now says what the server runs the app with: the `node` on PATH and where it comes from (nvm, system, volta, fnm, asdf), the package manager, pm2 and the Node each of this app's processes runs with, Docker (rootless, compose, docker group), the proxy, the OS, the server's addresses, what the domain resolves to, the zero-downtime state and the certificate — in the same call, no extra round trip, no public-IP lookup. Two new warnings: pm2 running the app with another Node than the build, and zero-downtime on while the proxy still targets the TCP port. `plan` prints the same environment line first. deploy-ui: an **Environment** card on the Server screen.

## 0.13.5

### Patch Changes

- 8556a27: `status` carries the app's public links (`links`: app, API, health check, tenants' pattern) behind a proxy. Zero-downtime messages: the switch names the compose colour (`api-blue`, not the pm2 process name), and with unmanaged Apache vhosts the "proxy still targets the TCP port" warning names the vhosts and the socket line to put in them instead of pointing at install.

## 0.13.4

### Patch Changes

- 389e98a: A run from a terminal logs like a run from the UI: a tool's streamed output (a build, `compose up`) reaches the run log too, line by line, and is shown on the terminal as it comes; and the app's name is never redacted, even when a `.env` key holds it (an S3 access key that defaulted to it hid every "mukanda" in the log), as `--json` already did.

## 0.13.3

### Patch Changes

- 3a2e201: Zero-downtime under compose: the first run no longer fails in preflight. Every `docker compose` command passed `-f <stateDir>/compose.zero.yml` as soon as `zeroDowntime` was on, but the release writes that file — so before the first zero-downtime release compose refused the missing file (and C1 then misread port 3001 as foreign). The override is now passed only once it exists.

## 0.13.2

### Patch Changes

- 6ade3de: A `run`, `env` or `rollback` started from a terminal (by hand, cron or CI) now writes its run log too, with its runId in the lock — the deploy UI follows it like its own runs (Active run, Attach, Show its log). The terminal prints exactly what it did; the log holds what the deploy reports, the `.env`'s values redacted. A tool's streamed output stays on the terminal.

## 0.13.1

### Patch Changes

- 734fa40: Zero-downtime under compose works with real images: each colour keeps the app's port open inside its own container too (`BASALT_LISTEN_KEEP_PORT`), so container healthchecks and `<service>:<port>` calls keep working; a colour that runs as its own user (`USER app`, rootful Docker) gets the socket directory's group (`group_add`) to create its socket, and install makes `/run/basalt/<app>` 2770.

## 0.13.0

### Minor Changes

- fc36287: Two-person approval (`policy.approval`): `basalt-deploy request [--note]` fetches and pins the branch's tip; someone else (another SSH key, or another name without `ExposeAuthInfo`; limited by `approvers`) runs `approve <id>`; the next `run` deploys exactly that commit once, before `expiresHours`. Never overridden. Requests, approvals and the release that used one go to the audit log; `approvals` lists them; `plan` reports the request for the UI.
- 9719460: An audit you can prove (RFC 0011 phase 3): every release and hold is appended to `<state dir>/audit.log`, each line hashed and chained to the one before; `basalt-deploy audit [--verify] [--format=csv|json] [--since=<date>]` lists, verifies and exports it (CSV cells neutralised against formulas). With `ExposeAuthInfo yes` in sshd, the SSH key fingerprint that opened the session is recorded as the release's `key`. With `audit.syslog`, each syslog line carries `chain=<16 hex>`, the log's head, as an anchor off the server.
- 23bdfb5: Backups you can trust: every dump is read back (`pg_restore --list`, where it was made) before migrating — `backup.verify`, on by default; `backup.offsite` copies each dump to any S3 API (keys in `deploy.env`, streamed, SigV4) and fails closed unless `required: false`; `basalt-deploy restore-drill [--dump=<file>]` restores the newest dump into a scratch database, counts its tables and drops it, under the lock and recorded in the audit log (`kind: 'drill'`).
- 37e6fb4: Every release records `action` (`run` or `rollback`) and, for a run, `lead`: the commits it brought and their median commit → release time (RFC 0011 phase 4, what the DORA metrics need).
- 7e610d9: `notify` (RFC 0011 phase 1): Slack, Teams or a signed webhook hear when a run starts and how every release ends (ok, failed, rolled back, …). The config names keys of `<state dir>/deploy.env` (or the environment), never URLs; a notification is best effort and never fails a deploy. `basalt-deploy notify [--event=<e>]` sends a test to every target.
- c06ae8d: `policy` (RFC 0011 phase 2): freeze periods and deploy windows (preflight), the incoming commit green on GitHub (`requireChecks`) or signed (`requireSigned`, checked before the merge), and a typed confirmation (`confirm`, `--yes=<app>` without a terminal). A refusal is a `policy.*` preflight error and changes nothing; `run --override="<reason>"` goes through, recorded as the release's `override` and notified. A rollback is never stopped by time. `plan` reports the same, and its result carries `confirm` for the UI.
- 15e1198: Zero-downtime for compose (RFC 0012 phase 2): `compose({ zeroDowntime: true })` writes `<stateDir>/compose.zero.yml` with `<service>-blue`/`-green` extending the upstream service (no port, `/run/basalt/<app>` mounted, the listen preload in `NODE_OPTIONS`), brings the other services up with `--no-deps`, recreates only the idle colour, checks it on its socket, moves `current.sock`, then stops the old colour — and the original service once the proxy targets the socket. `container_name` on the upstream service is refused in preflight. The listen preload now acts wherever `BASALT_LISTEN_SOCKET` is set and makes the socket 0666 inside its 2750 directory.
- ca217f4: Zero-downtime releases for pm2 (RFC 0012): `pm2({ zeroDowntime: true })` runs the app in two colours on unix sockets in `/run/basalt/<app>`; a release starts the idle colour, checks it on its own socket, then moves the `current.sock` link the proxy targets (atomic `rename`), drains and stops the old one. A failed health check never serves; a verify failure moves the link back. No app change: the pm2 preload turns `listen(PORT)` into the socket. Install declares the socket directory to systemd-tmpfiles and writes the vhost/Caddy site with the socket once a release listens there; `basalt-deploy vhost` prints the socket lines for unmanaged vhosts.

## 0.12.0

### Minor Changes

- 624d4f8: **An API on its own host, with a managed proxy.** `caddy({ apiPrefix: '' })` and `apache({ apiPrefix: '' })` now mean that the whole host is the API: every path goes to the app as is, and no web root is served (no `DocumentRoot`, no `file_server`). Managed mode used to refuse `''`, so an API on `api.example.com` either answered only under `/api` behind a web root with nothing built into it, or gave up the managed proxy (`none()`, `managed: false`) along with its install, certificate and C1/C2 checks. Three apps had hit this.
  
  `build.web` together with `apiPrefix: ''` is refused, because that web would never be served. `basalt-deploy init` writes `apiPrefix: ''` when the project has no web directory. Root's install accepts `''` in the plan. The output for prefixed proxies is unchanged byte for byte.
- 3871980: `basalt-deploy metrics` (read-only, no lock): the disks the deploy writes to, memory, load, and Docker's space with this app's images (other apps' images summed, never named). `plan` and `run` now check the disk before the build — a warning below 8 GB free or at 90 %, an error below 3 GB or at 95 %; `--skip=disk` deploys anyway. `attach` on a run log cut by a full disk says so and how the run ended, instead of «run log corrupt».

## 0.11.0

### Minor Changes

- dc3c0c8: Three gaps found on a first real server:
  
  - **A new SeaweedFS store gets a random access key** (20 hex characters) instead of the app's name. The name was then learnt as a secret, and `--json` output redacted it everywhere: in the container, the database user, the state path, which made a failure unreadable. An existing store keeps its key. `seaweedfs.accessKey` still sets one explicitly.
  - **The redactor never hides the app's name.** A secret-named key that holds it (`S3_ACCESS_KEY` from older stores, `BASALT_PG_USER`) is no longer redacted. This includes a value learnt from the `.env` before the config was known.
  - **`bootstrap` without `packageManager`.** Phase 2 always runs `pnpm install`, but bootstrap only installed pnpm when `packageManager` named it: it planned nothing and died at `pnpm install` with exit 127. It now takes the lockfile's pnpm, else `packageManager`'s, else a pnpm ≥ 9 already on the server. With none of those, it stops up front, in `--dry-run` too, and says to run `corepack use pnpm@<version>`.
  - **`install-plan` warns when root's command cannot start**: when `node` is a per-user install (nvm, fnm, volta, asdf) and there is no system Node, `sudo -H npx` fails with `npx: command not found`. The warning gives the NodeSource commands.
- 959edc9: Two more gaps from a first real server:
  
  - **Answers are checked against the app's schema at the question.** With `env.schema` set, each `ask` answer runs through the app's `src/env.ts` as soon as it is typed. If the schema refuses it, the question is asked again (up to three tries). Only that key's issues count, and the warning repeats the schema's rule, never the value. A 31-character token the schema wants at 32 used to pass the question and fail only at validate.
  - **`init --server` pins the pm2 port behind Apache.** The vhost names the port and is written before the first deploy, so an `auto` port picked at deploy time might not be the one it says. `init` now writes `pm2({ port })`: the loopback port the domain's existing vhost proxies to, or else the first port free on the server now. A comment names it. Caddy keeps `auto` with `avoid`, since it writes its own site.
- da1faab: The last two gaps from a first real server:
  
  - **`install` handles a missing TLS certificate before it writes the Apache vhost.** The managed vhost names `/etc/letsencrypt/live/<certName or domain>`. Without that certificate, `apachectl configtest` failed and install put everything back and stopped. Install now checks first. If the certificate is missing, it offers to get one from Let's Encrypt, after asking: it installs certbot and the Apache plugin when needed, then runs `certbot certonly --apache`, which never edits a vhost. A "no", or no terminal, stops with the commands to run by hand. Tenants on subdomains need a wildcard, which only a DNS challenge issues, so install says how and runs nothing.
  - **New `basalt-deploy vhost [--port=<n>]`.** It prints the vhost `install` would write, for this checkout's path and the app's port, on stdout. It is the starting point for `apache({ managed: false })`, replacing a vhost copied from an example with someone else's `/var/www/…` path and port. It does not speak `--json`, since its output is the file itself.

## 0.10.1

### Patch Changes

- 39a6055: `init` at a terminal: a choice answered outside its options (`tenants`, `proxy`) is asked again instead of aborting init (three tries); the prompts no longer print a doubled `: :`; the tenants question names what it means — `Multi-tenant, each tenant on its own subdomain (<tenant>.<domain>)? subdomain | none`. Flags are unchanged: `--tenants=yes` still fails at once.

## 0.10.0

### Minor Changes

- 22daaca: **deploy:** the `pm2()` runtime gives the app its `env.file`. Before, the process got only `NODE_ENV`, `PORT` and `HOST`: `validate` read the file and passed, then a scaffolded app (`start: node dist/src/server.js`) booted without its secrets — `EnvValidationError`, failed health check. The process now gets the file's path (`BASALT_ENV_FILE`) and a preload in `NODE_OPTIONS` that loads it only in the processes pm2 manages (`pm_id`), so neither the pm2 daemon nor `pm2 save`'s dump ever holds a value. Exported variables still win, a custom or absolute `env.file` is honoured, `NODE_OPTIONS` set in the file is passed on, an unreadable file stops the app with one line. `pm2({ loadEnv: false })` keeps the old minimal environment (preflight warns when the start script then shows no loader). A CI job checks it against real pm2 (start, restart --update-env, kill + resurrect).
  
  **create-basalt:** `start` is now `node --env-file-if-exists=.env --enable-source-maps dist/src/server.js` (with `engines.node >=22.9.0`), and the generated `.env`/`.env.example` no longer set `NODE_ENV=development` — `pnpm dev` and `pnpm basalt` set it themselves, so `pnpm start` loads `.env` and still runs as production (fail-closed secrets). `update` offers the new `start` to an app whose `start` is the exact previous one, swaps the 1.11–1.14 `.env.example` header, and prints a manual step when `.env` still sets `NODE_ENV=development`; `doctor` notes both.

## 0.9.0

### Minor Changes

- e2cbfb6: `status` says where the code comes from. The JSON result adds `source: { remote, branch, url? }`, and the human output prints `source: origin/main (github.com/acme/app)`. The address is reduced to `host[:port]/path`: no scheme, credentials, query, fragment or `.git`. A local path or anything outside a plain host-and-path grammar gives no `url`. The git call is bounded and never stops `status`. This is additive within protocol v1.

## 0.8.0

### Minor Changes

- 5f17048: Commit lists for the plan, the history and a rollback. `plan` reports the commits a run would deploy (`PlanResult.commits`). It fetches the branch into a private ref that it deletes again, and never touches the tracking ref `run` merges from. `status --json` adds the subject of each release (`StatusResult.subjects`). A new read-only command, `commits --from=<sha> --to=<sha>` or `commits --rollback [--to=<sha>]`, lists the commits between two releases, or what a rollback would take out of production. It resolves the target with the same function `rollback` uses. The lists hold the whole ancestry, with merges marked, and show both sides when history diverged. Each list is capped at 50 commits and reports the true total. Every git call is bounded in time and output (the new optional `ExecOptions.timeoutMs` and `maxOutputBytes`). The text is sanitised, capped and redacted. A list that cannot be read is reported as unavailable with a reason, and never stops a command. Additive within protocol v1.

## 0.7.0

### Minor Changes

- d778b5f: `system: { packages: [...] }` — the OS packages an app runs (OCR, PDF tools, `unzip`), as Debian/Ubuntu apt names. Each name must match `[a-z0-9][a-z0-9.+-]{1,62}` (never an option, never shell syntax), once. Every deploy checks them as the app user (`dpkg-query`, argv only): a missing one is the new **C12** error, which stops the run before anything is built and prints `sudo apt-get install -y <missing>`; a server without `dpkg-query` gets a warning. `plan` prints `system: … (installed)` or `(missing: …)`. Root installs them: the install plan carries the list as data (validated again by root, which never loads `deploy.config.ts`), and `bootstrap` (phase 3) and `install` run `apt-get update` and `apt-get install -y --no-install-recommends` for the missing ones, non-interactively, after a "yes" at the terminal (`bootstrap --dry-run` shows the commands).

## 0.6.1

### Patch Changes

- b6a67ed: SeaweedFS: 1 GB volumes and an explicit volume count (`-master.volumeSizeLimitMB=1024 -volume.max=1000`). By default SeaweedFS allows (free disk / 30 GB) volumes and grows seven per bucket: on a server with little free disk the second bucket had none, and every write to it was a 500 (`No writable volumes and no free volumes left`). Volumes take no disk until they hold data. The next deploy recreates the container with the new command; the data stays in its volume.

## 0.6.0

### Minor Changes

- b53d878: SeaweedFS in place of MinIO (RFC 0010). MinIO's community edition is archived, and `minio` is removed: `dockerInfra(app, { minio })` and `external({ minio })` are refused with the way out.
  
  - `dockerInfra(app, { seaweedfs: { buckets } })`: one `chrislusf/seaweedfs:4.48` container. Only the S3 API is published (127.0.0.1); master, volume and filer listen on the container's loopback; Iceberg and Lance are off; the admin gRPC requires a generated signing key (4.48 otherwise accepts identities from any neighbour on the network). Healthy once a volume server has joined, not only `/healthz`. Its credentials are not in the data, so new ones on an old volume are a rotation.
  - `external({ s3: { keys, hostEndpoint, buckets } })`: any S3-compatible store, checked with the `.env`'s credentials before the build.
  - Buckets, versioning and the expiry rule over the S3 API (SigV4, signed in the deploy) instead of `mc`: the rule is added next to existing ones, then read back.
  - Moving off MinIO: the README.

## 0.5.4

### Patch Changes

- dcb8660: `bootstrap` refuses to install a pnpm older than 9.0.0 globally as root (the app user's `packageManager`/lockfile picks the version; root now sets the floor). The root tool check is documented as a guard against running the wrong copy, not a defence against a tampered one.

## 0.5.3

### Patch Changes

- 470009c: Security review fixes:
  
  - `bootstrap` no longer hands root's terminal to the app user's steps (`pnpm install`, `env` without a terminal): their output comes through a pipe, line by line, sanitized, so a process a postinstall leaves behind cannot read root's keystrokes. The install-plan error is sanitized too, and root's probes run from `/`, not `/tmp`.
  - The Apache vhost sets `-FollowSymLinks +SymLinksIfOwnerMatch` on every directory above the checkout (a parent the app user can write could hold a link swapped in for the checkout). Installed vhosts show a one-time diff. `install` refuses a checkout reached through a link, and warns under Caddy when a parent is writable by another user.
  - `install` never replaces a site file that is another app's (written by install for it, or serving other names), and Caddy `extra` site blocks are checked against co-hosted sites' names.
  - The plan's `dir` is a closed set of characters (letters, digits, `. _ @ + -`); Caddy `extra` refuses zero-width characters.
  - Redaction knows more secret names (`*_KEY_*`, `PASSWD`, `*_PWD`, `APIKEY`, `PRIVATE`, `SALT`) and catches multi-line values whole, escaped and line by line.

## 0.5.2

### Patch Changes

- b64cfec: The package READMEs link to the new illustrated guide, [Deploying to a server](https://basaltkit-docs.pages.dev/guide/deploy) (English and Portuguese): a first server, everyday deploys from the terminal and the local UI, and troubleshooting. The `@basaltkit/deploy-ui` README also shows a screenshot of the Plan & deploy page.

## 0.5.1

### Patch Changes

- d90a168: Fixes found on the first real server (nvm, an older install):
  
  - Everything the deploy starts (`pnpm`, `node`, the app's scripts) gets the directory of the node it runs on first on `PATH`. Under nvm, fnm or volta, a non-interactive shell (`ssh host cmd`, cron, `@basaltkit/deploy-ui`) has no `node` or `pnpm` on `PATH`, and `plan` failed with `[C9] node is not on PATH` even when the deploy itself was started with node's absolute path.
  - A new preflight warning, `state-dir`, when `/var/lib/basalt` exists but `/var/lib/basalt/<app>` is missing or not reachable by the app user. Before, the deploy fell back to `<checkout>/.basalt` without saying so.
  - `install` makes `/var/lib/basalt` 0755 when it finds it 0700, so the app user can reach its own 0700 directory below.
  - The `dumps` hint for dumps left in `backups/predeploy` creates the new directory first (`install -d -m 700 … && mv …`). The `mv` alone failed when no dump had been taken there yet.
- 50499cf: `passEnv` hands compose the value the env step just wrote. When a deploy changed a passed key (a recreated Redis, a generated URL), the service got the `.env` from before the change and could not authenticate.

## 0.5.0

### Minor Changes

- 9cd8edb: `cancel <runId> --first-only` (RFC 0008 §8.5): sends only a first signal. When the run was already cancelled once, from any client (the `<runId>.cancel` marker on the server says so), it is refused with the new protocol error code `already-cancelled` (exit 1) and nothing is signalled. A client that asked for the mild cancel, which stops at a step boundary, therefore never sends the immediate one by surprise. Additive: a plain `cancel` behaves as before.
- d9bea2b: Machine mode (RFC 0008): a program can drive the deploy over the system `ssh`, as the app user, with no daemon and no listener.
  
  - **`--json`** on `status`, `check`, `plan`, `run`, `env`, `rollback`, `install-plan`, `attach` and `cancel`: stdout carries only NDJSON events in a versioned envelope (`{v:1, type, ts, seq, runId?}`) — `hello`, `step-start`/`step-end`, `log`, `finding`, `prompt`, `result` (a typed payload per command), `error` (with a `code`), `done`. Children's and `deploy.config.ts`'s output is always the text of a `log` event, sanitised, never interpreted. Every string of every event is redacted (generated, asked-secret and secret-named `.env` values, URL passwords, infra passwords, secret answers; raw and URL-encoded) before it is serialised. `init`, `install` and `bootstrap` refuse `--json`.
  - **`--answers=stdin`** for `run` and `env`: answer lines `{"v":1,"type":"answer","id":"env.KEY","value":"…"}`, checked strictly; an unknown id, a duplicate or a malformed line fails before the lock; an unanswered secret never takes a default; `--answer-timeout` (default 600 s). `plan --json` lists the questions.
  - **`run --detach` / `rollback --detach`**: the run starts in its own session and owns the deploy lock (`LockHolder.runId`); `attach <runId> [--from-seq] [--follow]` replays its run log (`<stateDir>/runs/<runId>.ndjson`, 0600, kept 50 / 30 days, 64 MiB cap); `cancel <runId>` sends SIGTERM only to the matching lock holder. `status --json` reports the active and last run. `--via=ui` is recorded as the release's `via`.
  - New subpath **`@basaltkit/deploy/protocol`**: the event and payload types, `parseEvent` and `parseAnswerLine`, with no CLI and no Node API at load.
  - API (additive): `Output` gains `step(title, id?)` and the optional `stepEnd`, `finding`, `result`; `Host` gains the optional `createLog`, `readFileRange`, `spawnDetached`, `kill`, `processCmdline`, and `prompt` an optional third argument; `ExecOptions.onOutput`; `DeployError` gains `code` and `hint`; `RunOptions` gains `via` and `protocol`; `main` takes an optional `CliIO`.
  
  Hardened after review: the config's output is held until its `.env` is learnt (and its load errors reported after), stderr writes are events too, lines are redacted before they are cut (a line past 64 Ki keeps only its first piece), every string of every event is sanitised, nothing follows `done`, a late bad answer line still fails closed, a bare-origin `*_URL` is not redacted, `check` always ends its step, a piped child that leaves a background process no longer holds the deploy, a second signal stops the run's process group and a detached run's lock is not stale while that group lives, and `attach` gives a finished run a moment to write `done`. `@basaltkit/deploy/protocol`'s declarations no longer need Node types; `Host.onSignal` takes an optional `second`, and `Host` gains the optional `processGroupAlive`.
  
  Without `--json` every command prints exactly what it printed before (a snapshot recorded on the previous code guards it). Behaviour changes in human mode: `--via` accepts only `ui`; a second signal also sends SIGTERM to the deploy's process group when it leads one (the step's child no longer outlives it); `cancel` is a new command; `--answers`/`--detach`/`attach` without `--json` are refused.
- 5ef14ee: Phase 0 hardening (RFC 0006 §14). **Breaking (0.x minor):**
  
  - **`install` no longer runs the app user's code as root.** It is now two halves: as the app user, `node node_modules/@basaltkit/deploy/dist/bin.js install-plan` writes a data-only plan and prints the root command; as root, `cd / && sudo -H npx --yes --package=@basaltkit/deploy@<exact version> -- basalt-deploy install --plan=<file> --user=<name>` validates the plan and never loads `deploy.config.ts`, `tsx`, `node_modules` or the `.env`. The old `sudo node node_modules/…/bin.js install --user=<u>` is refused with these instructions. Env files are handed over through `O_NOFOLLOW` descriptors (a planted symlink or hard link is refused), root writes only under root-only directories, and as root `install`/`bootstrap` refuse to run from files another user can change (`--unsafe-tool` to override). The exported `install(ctx, user)` becomes `install(host, plan, user)`; `buildInstallPlan`, `parseInstallPlan` and `readInstallPlan` are new.
  - **`bootstrap` never loads the config**: it runs the user's steps as argv in the checkout (`--dir=<checkout>`), takes the proxy and `bootstrap.*` from the user's install plan (swap, ufw and Caddy now come after `pnpm install`/`env`), runs `install` in-process, and lets `env` ask at the terminal.
  - **Config validation** now refuses: a `branch`/`remote` git could read as an option; `webRoot` outside the checkout, a dot directory or the checkout itself; an `apiPrefix`, `certName`, `proxy.root` or `onDemandTls.ask` that is not a plain path/name; env files outside the checkout other than directly in `/etc/<app>/`; a `backup.dir` that leaves the checkout; a compose job `once.exists` that is not an absolute path pattern.
  - **Root is refused** for `run`, `env`, `rollback` and every command that loads `deploy.config.ts`, unless `--allow-root` (`allowRoot`).
  - **Pre-migration dumps** default to `<stateDir>/backups` (0700) instead of `<checkout>/backups/predeploy`; `backup.dir` keeps the old place.
  - `Host` gains `pid`, `hostname`, `processAlive`, `createExclusive`, `onSignal`, `chmod`, `realpath`, `readPlainFile` and `secureOwner`; `stat` also returns `mode`, `uid` and `gid`.
  
  Also:
  
  - A deploy lock (`<stateDir>/deploy.lock`) for `run`/`env`/`rollback`/`install`: a concurrent deploy exits with code **3**; a stale lock (dead pid, same host) is taken over; `status` shows it.
  - SIGINT/SIGTERM/SIGHUP stop `run`/`env` at the next step boundary (code put back, release recorded `aborted`, exit 130); the release, `rollback` and `install` finish first.
  - `rollback` onto a commit that does not answer exits 1 and records `rollback-unhealthy` (never a rollback target again); it refuses a dirty tree, verifies `--to`, and **holds** the commit it left (`run --unhold` to deploy it anyway).
  - A failed migration is recorded `failed-migration` and prints the `pg_restore` of the pre-deploy dump.
  - The fetch names `refs/heads/<b>:refs/remotes/<r>/<b>` after `--`.
  - The `.env`'s mode/owner are checked, and the mode fixed to 0600 by `env`/`run`.
  - Releases record `actor` (`--actor`, `$BASALT_DEPLOY_ACTOR`, `$USER`), `client` (SSH) and `via`; `audit: { syslog: true }` logs each release with `logger`.
  - C8 now reports an untrusted certificate with its names (the real host never did); the secret prompt refuses to ask rather than echo on a Node without the readline internal it relies on; a compose job's `once.exists` reaches the shell as `$1`, never as script.
- 3ebf5be: Phase 0 review fixes (RFC 0006 §14). **Breaking (0.x minor):**
  
  - **`bootstrap` requires `--dir=<checkout>`** (absolute). It is never taken from the working directory: run as documented from `cd /`, it planned `chown -R <user>: /`. The directory must be a link-free path holding `package.json` and `.git`, not a system directory; the `chown -R` of a checkout the user does not own asks first.
  - **`install` never hands over a directory that is not the app's.** Reserved app names (`systemd`, `ssh`, `apt`, `docker`, `basalt`, …) cannot keep env files in `/etc/<app>/`; an `/etc/<app>` a Debian package ships, one with subdirectories, or any directory or env file another account owns is refused; one root created by hand needs a "yes". `/var/lib/basalt/<app>` owned by another account is refused.
  - **The managed Apache vhost must be `<app>.conf` or `<app>-*.conf`**, and `install` refuses a domain another vhost or Caddy site already serves (or a name under its wildcard).
  - **Caddy `extra`** may not hold control or direction characters, nor `import`.
  - **The rendered vhost changes** (a one-time drift warning on existing installs): `Options -Indexes -FollowSymLinks +SymLinksIfOwnerMatch` and `AllowOverride None` on the checkout and the web root; the vhost and Caddy site headers name the `install-plan` flow.
  - `Host` gains `removeFile` (unlink, never recursive).
  
  Also:
  
  - `bootstrap` runs the app user's steps off root's terminal (`setsid -w`; `env` in its own pty via `script`): no TIOCSTI on sudo < 1.9.14 / kernel < 6.2.
  - The deploy lock is read without following a link and removed with `unlink` only; a stale lock is taken over by one process (an `O_EXCL` takeover file).
  - The fetch refspec is forced again (`+refs/heads/<b>:…`): a branch rewritten upstream after a rollback deploys; `merge --ff-only` still guards the checkout.
  - A bare `rollback` never picks the commit an automatic rollback just left; a signal no longer aborts a deploy once its migration started.
  - The preflight warns (`dumps`) when dumps would go inside the checkout unignored by git or into a Docker build context, and about dumps left in `backups/predeploy`; a hold written before `install` is still read.
  - `install` prints what it is about to do; the printed root command shell-quotes the plan path; `webRoot: './web/dist'` is accepted again; `managed: false` proxies are not held to root's `webRoot`/`apiPrefix` rules.

### Patch Changes

- 7490752: `basalt-deploy ui` prints how to start the local UI (`@basaltkit/deploy-ui`, RFC 0009) on the operator's machine, and exits 0; with `--json` it is refused (`unsupported`). It loads no config and spawns nothing: the package gains no listener and no dependency.

## 0.4.1

### Patch Changes

- 93fad8d: The preflight no longer reports `runtime.attach: <container> does not exist` for the dedicated infra's own containers: on a new server the infra step creates them before the release.

## 0.4.0

### Minor Changes

- 79bd887: Dedicated infra for apps that run in compose: `dockerInfra(app, { project, access: 'containers' })` creates the containers in their own compose project and writes URLs that name them (`myapp-pg:5432`), while migrations and the dump get the `127.0.0.1:<published port>` form; a compose runtime sharing its project with its infra is refused. `compose({ passEnv })` hands `.env` values (a Redis URL with its password) to compose interpolation from memory only. The app role's URL follows a recreated database and keeps its password.

## 0.3.1

### Patch Changes

- 99f3b78: The README, the JSDoc examples and the comments shipped in `dist` use generic names (`acme.example.com`, `globex`) instead of the production apps' domains, container names and providers.

## 0.3.0

### Minor Changes

- 9177a6c: Typed config (RFC 0007 §2): `defineDeploy<typeof env>` types every `.env` key the config names (`env.fixed`/`generate`/`ask`/`derive`, `backup.urlKey`, infra `urlKey`s, `migrate.env`) from the app's `defineEnv`, with values following the schema (enum members, digits, `true`/`false`). `health.path` must start with `/`. Every field documents its default. New command `basalt-deploy check`: validates the config and types it with the app's own `tsc`, without a server. Configs without the type argument are unchanged.
  
  `basalt-deploy init` writes `deploy.config.ts` from the project (RFC 0007 §3): the env schema read as text (secrets the app mints are generated, provider-issued ones and required keys asked), Prisma central/tenant migrations or the app's `db:deploy`, `web/`, a production compose file whose images are variables (Dockerfiles from `build:` or `docker/<name>/`), else PM2 with dedicated Postgres/Redis/MinIO from the env keys; with `--server`, the Apache vhosts already serving the domain and the ports taken. It never overwrites a config and runs `check` on what it wrote.
  
  Declarative services (RFC 0007 §4–§6): `external({ postgres: { container, urlKey, appRole }, redis: { container }, minio: { container, buckets } })` checks the containers in the preflight, keeps the app's database role (created when missing, password from the `.env`, DML through default privileges; every `tenant_*` schema after `tenant:migrate`) and the buckets (`versioned`, `expireDays` added once), and dumps inside the external Postgres. `dockerInfra` services take `container` and `appRole`. `compose({ attach, jobs })` connects containers the project does not own to its networks (creating the project first on a fresh server) and runs one-off jobs before `up`; volumes the compose file declares `external` are created when missing. `verify: { logs, http }` fails — and rolls back — a release whose service logs a pattern or whose URL does not answer. Every service and container name is checked in the preflight. The public health check now runs under the health step.
  
  `basalt-deploy bootstrap --user=<name>` prepares a fresh Ubuntu/Debian server (RFC 0007 §7): base packages, Docker with compose, Node at `engines.node`, the pnpm the lockfile records, swap under 6 GB of RAM, ufw only when nothing else listens, Caddy when the proxy is `caddy()`, the checkout and the docker group for the user, then `pnpm install` and `env` as the user and `install` as root; `--dry-run` lists every command. New `caddy()` proxy target (RFC 0007 §8): `install` writes `/etc/caddy/sites/<app>.caddy` (and the main Caddyfile on a stock server, with the on-demand TLS `ask` endpoint), validates and reloads; deploys diff it and check C1/C2/C8. `init --proxy=caddy`.

## 0.2.1

### Patch Changes

- 80dc345: `backup.container`: with external infra, the pre-migration `pg_dump` runs inside the named Postgres container (`docker exec`, password in the environment only), with a preflight check that the container is running and a matching restore command. The public health check now prints its URL when it passes.

## 0.2.0

### Minor Changes

- 70146bd: Phase 2 of RFC 0006 (§13): Docker Compose apps. `compose({ file, images, upstream, env, keepImages })` builds each image once per commit as `<tag>:<7-char sha>` (skipped when it exists), starts the project with `compose up -d`, checks the upstream service's own healthcheck and that no service is restarting, rolls back to the previous commit's images without a rebuild, and after a healthy release removes `<sha>` tags of the configured images outside the last `keepImages` releases (tags must be `<app>` or `<app>-…`, C4). C1 understands a port published by `docker-proxy`. New: `hooks.infra` / `hooks.verify` — the app's own commands at fixed points (a failing `verify` rolls back); `migrate.command` and `migrate.env` (values that override the `.env` for the migration and the pre-migration dump, e.g. host URLs for container names); `env.file` may be absolute and `env.mirror` keeps exact copies (a differing mirror is C10); `apache({ managed: false, vhosts })` checks C1/C2 on vhosts the app writes itself and never writes them; `install` gives an env file outside the checkout — and the app's own directory — to the deploy user. C1 now reads quoted `ProxyPass "/x" "http://127.0.0.1:N/"` lines, which it silently skipped before. Under compose the `.env` gets no `PORT`.

## 0.1.4

### Patch Changes

- 850cb7e: What the first `install` on a server showed. The install hint is now `sudo "$(command -v node)" node_modules/@basaltkit/deploy/dist/bin.js install --user="$USER"`: with a per-user Node (nvm, fnm, volta) root has no `node` on its PATH, and `sudo node …` failed with "command not found". No message suggests `pnpm exec basalt-deploy` any more — pnpm ≥ 12 may rewrite `pnpm-lock.yaml` on any command in the checkout; the closing line of `install` and the "no PORT yet" error now give `node node_modules/@basaltkit/deploy/dist/bin.js run|env` (new export `RUN_COMMAND`), and the README and usage say why. The state-directory step of `install` now says what it did: the directory and its owner, how many releases it copied (or that it kept the existing history), and whether it created `/etc/basalt/<app>.json`.

## 0.1.3

### Patch Changes

- 6bab93e: A deploy no longer blocks itself on a lockfile the package manager rewrote. pnpm ≥ 12 rewrites `pnpm-lock.yaml` (`packageManagerDependencies`) on any command run inside the checkout when the committed lockfile was written by another pnpm; that made preflight's own `pnpm --version` dirty the tree it then refused, and left the lockfile modified after `pnpm exec`/`run` for the next deploy to refuse. The version probes (C9) now run outside the checkout, which also reports the pnpm actually installed. The dirty check runs first, before any other command, and when only a lockfile is modified it says it was most likely the package manager and how to get out. A lockfile rewritten during the build, the migrations or the start is put back to the committed version — said once, as a C11 warning, with the fix that belongs in the repository.

## 0.1.2

### Patch Changes

- 19cd5e3: New check C11: a `packageManager` the lockfile does not record. pnpm 12 writes the pnpm it runs as into `pnpm-lock.yaml` (`packageManagerDependencies`) and its frozen install refuses a lockfile without it, or with another version — which failed two production deploys half-way through the build after `packageManager: pnpm@12.3.4` was committed with a lockfile written by pnpm 11. It runs in preflight and again on the commit the fetch brings (preflight sees the commit before it), stopping before any install and putting the previous commit back, with the fix: `pnpm install --lockfile-only` with the declared pnpm. Checked when pnpm ≥ 12 is declared or the lockfile already records a version.

## 0.1.1

### Patch Changes

- 0dd8440: What the first production deploy (Acme) showed. Preflight now probes the git remote with prompts disabled: missing credentials are a warning at a terminal (with how to store them once) and an error without one, before anything changes; a branch missing on the remote is an error. Without a terminal the fetch runs with prompts disabled, so cron and CI fail instead of hanging. `prisma migrate deploy` runs by default only when `build.prisma` is set, and the pre-migration dump only when something is migrated and there is a Postgres to dump (`backup.beforeMigrate` and `migrate.central` still force either way); `plan` says why a step is skipped. The env, infra, validate and release steps print what they did. Every install hint is now `sudo node node_modules/@basaltkit/deploy/dist/bin.js install --user="$USER"` (`INSTALL_COMMAND`), which works when root has no pnpm on its PATH.

## 0.1.0

### Minor Changes

- abe7f86: New package (RFC 0006, phase 1): `basalt-deploy` deploys a Basalt app on one Linux server — `plan`, `run`, `env`, `rollback`, `status`, and `install` (root, once). `deploy.config.ts` (`defineDeploy`) declares the `.env` (fixed / generated once / asked once / derived / forbidden), dedicated Docker infra adopted or created by name (`dockerInfra`: Postgres, Redis, MinIO on 127.0.0.1, credentials read back from running containers), the build, migrations (central + `tenant:migrate`), a PM2 runtime and an Apache proxy whose vhost is written only by `install` and diffed, never rewritten, on every deploy. Every run validates the `.env` against the app's own `defineEnv` schema in a child process that sees only the file, dumps the database before migrating, health-checks on loopback and through the public URL, and rolls the code back when the release does not answer (never over a migration marked `destructive`). Preflight checks C1–C10 cover a foreign process on the app port, `sites-enabled` copies, a PM2 process running from another directory, process names outside `<app>-`, malformed `.env` lines, `"0"` read as true by a coerced boolean, a volume given a new password, the apex and wildcard certificates, the package-manager major, and forbidden or drifted keys. Secrets never reach a command line, the compose file or the terminal.
