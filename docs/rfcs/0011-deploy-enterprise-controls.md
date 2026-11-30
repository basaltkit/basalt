# RFC 0011 — `basalt-deploy`: notifications, policies, an audit you can prove, and the numbers

- **Status:** Accepted — all four phases implemented (notifications, policies, audit log, DORA metrics), one PR each
- **Author:** Marcio Zebedeu
- **Date:** 2026-11-30
- **Affects:** `@basaltkit/deploy` (config, pipeline, two read-only commands), `@basaltkit/deploy-ui` (screens over what the CLI already reports)
- **Builds on:** RFC 0006 (pipeline, releases.json), RFC 0008 (`--json` protocol), RFC 0009 (the local UI)
- **Non-negotiables honoured:** `deploy.config.ts` holds no secrets; nothing listens on the server; a notification can never fail a deploy; a policy fails closed and an override is recorded, never silent; the UI still does exactly what the SSH account can

---

## 0. TL;DR

What a team that answers to an auditor or a client asks of a deploy tool, and
`basalt-deploy` 0.12 does not do yet:

| Phase | What | Where |
| --- | --- | --- |
| 1 | **Notifications**: Slack, Teams or a signed webhook on start and on every release outcome | `notify` in the config, `basalt-deploy notify` to test |
| 2 | **Policies as code**: freeze windows, the commit green in CI, signed commits, a typed confirmation for production | `policy` in the config, preflight findings, `--override=<reason>` recorded |
| 3 | **An audit you can prove**: the SSH key that deployed, a hash-chained log, an export | `<stateDir>/audit.log`, `basalt-deploy audit [--verify] [--format=csv]` |
| 4 | **DORA metrics**: deploy frequency, lead time, change failure rate, time to restore | the deploy-ui, from `status` and `commits` |

Zero-downtime releases for Docker and multi-server fleets change the runtime
itself and get their own RFC.

## 1. Notifications (phase 1)

```ts
notify: [
  { kind: 'slack', url: 'SLACK_DEPLOY_WEBHOOK' },
  { kind: 'webhook', url: 'OPS_WEBHOOK', secret: 'OPS_WEBHOOK_SECRET', on: ['started', 'failed', 'rolled-back'] },
]
```

- **`url` and `secret` name keys, never values.** They are read from
  `<stateDir>/deploy.env` (0600, the deploy's own secrets — not the app's
  `.env`, which the app can read), then from the process environment (CI). A
  webhook URL is a credential: Slack's and Teams' URLs post to the channel.
- **Kinds:** `slack` (incoming webhook, `text` + blocks), `teams` (Workflows
  webhook, an Adaptive Card), `webhook` (JSON, below). `https://` only, or
  `http://127.0.0.1` / `localhost` for a local relay.
- **Events:** `started` (after the fetch: the commit is known) and every release
  status (`ok`, `failed`, `failed-migration`, `rolled-back`,
  `rollback-unhealthy`, `public-unreachable`, `aborted`). Default `on`: every
  status, not `started`.
- **The webhook body** is versioned: `{ v: 1, event, app, domain, sha, previous,
  status, actor, via, client, note, at, host, url }`. With `secret`, the body is
  signed: `x-basalt-signature: t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<body>">`,
  the Stripe scheme, so a receiver can refuse a replay by its age.
- **Best effort, bounded:** 5 s per target, targets in parallel, after the
  release is recorded. A failure is a warning in the run; it never changes the
  exit code or the release.
- **What a message never carries:** `.env` values, command output, the
  `client` address in Slack/Teams (it is in the signed webhook only).
- `basalt-deploy notify [--event=<e>]` sends a test message to every target and
  reports each one's answer; read-only otherwise, no lock.

## 2. Policies (phase 2)

`policy` in the config, checked in the preflight of `run` and `rollback`.
Each rule is an error finding; `--override=<reason>` (≥10 characters) lets one
run through and is recorded on the release and in the audit log, and notified.

- `freeze: [{ from, to, reason }]` (ISO dates) and `windows: { days, hours, tz }`
  — when deploys are allowed. A rollback is always allowed: restoring service
  is not a change.
- `requireChecks: { provider: 'github', repo, token: 'KEY' }` — the commit's
  combined status and check runs are green.
- `requireSigned: { allowedSigners: '<path>' }` — `git verify-commit` against
  an SSH allowed-signers file kept on the server, not in the repository.
- `confirm: true` — `run` asks to type the app name; the deploy-ui shows the
  same question. Without a terminal and without `--yes=<app>`, refused.

## 3. An audit you can prove (phase 3)

- **Who, authenticated:** with `ExposeAuthInfo yes` in `sshd_config`, the key's
  fingerprint from `$SSH_USER_AUTH` is recorded beside the declared actor. The
  declared name attributes; the fingerprint identifies.
- **`<stateDir>/audit.log`**: one NDJSON line per release (run, rollback,
  rollback-unhealthy — an override is on its release) and per hold, each with
  `prev` (the hash of the line before) and its own `hash`, so an edit to any
  line, the last one included, shows. `releases.json` keeps the last 100; the
  log keeps everything. `audit --verify` walks the chain and names the first
  broken line; `--format=csv|json` exports.
- **Anchored off the server:** a local chain cannot stop someone who rewrites
  the whole file and every hash. With `audit.syslog`, each syslog line carries
  `chain=<16 hex>`, the head after that release; shipped elsewhere, it is what
  a rewritten log no longer matches.

## 4. DORA metrics (phase 4)

The deploy-ui's **Delivery** screen computes them from the audit log
(`audit --json`, the last 500 entries): deploys per week, median lead time,
change failure rate (runs rolled back by the deploy or by hand later), and time
to restore (that release → the next healthy one). The deploy adds two facts to
each release so the numbers need no guessing: `action` (`run` or `rollback`)
and `lead` (the commits a run brought and their median commit → release time,
from `git log --format=%ct`). No other state on the server.
