# @basaltkit/deploy-ui

## 0.7.6

### Patch Changes

- Updated dependencies [55b98cf]
  - @basaltkit/deploy@0.17.0

## 0.7.5

### Patch Changes

- Updated dependencies [b1d3222]
  - @basaltkit/deploy@0.16.0

## 0.7.4

### Patch Changes

- Updated dependencies [1fcb5c2]
  - @basaltkit/deploy@0.15.0

## 0.7.3

### Patch Changes

- Updated dependencies [12e1a6b]
  - @basaltkit/deploy@0.14.0

## 0.7.2

### Patch Changes

- bc47ac5: The server's environment, as Forge shows it. `metrics` (and `--json` as `environment`) now says what the server runs the app with: the `node` on PATH and where it comes from (nvm, system, volta, fnm, asdf), the package manager, pm2 and the Node each of this app's processes runs with, Docker (rootless, compose, docker group), the proxy, the OS, the server's addresses, what the domain resolves to, the zero-downtime state and the certificate — in the same call, no extra round trip, no public-IP lookup. Two new warnings: pm2 running the app with another Node than the build, and zero-downtime on while the proxy still targets the TCP port. `plan` prints the same environment line first. deploy-ui: an **Environment** card on the Server screen.
- Updated dependencies [bc47ac5]
  - @basaltkit/deploy@0.13.6

## 0.7.1

### Patch Changes

- 8556a27: The app, one click away: an Application card on Status (the address, Open the app, API, health check, tenants), the domain as a link in the top bar, and an Open button at the end of a successful run — only `https://` addresses with a plain host become links, opened in a new tab with `noopener noreferrer`. The run log follows its newest line while you are at the bottom, and offers ↓ Latest lines when you scrolled up to read.
- Updated dependencies [8556a27]
  - @basaltkit/deploy@0.13.5

## 0.7.0

### Minor Changes

- fc36287: Two-person approval on the Plan screen (deploy 0.13+): request approval with a note, approve someone else's request, and Deploy waits for an approved request. The request id and note are validated again before the ssh command is built.
- 37e6fb4: The **Delivery** screen (deploy 0.13+): the four DORA metrics over 30 or 90 days with their 2023 tiers, whether the audit log's chain holds, the latest entries (who, SSH key, policy overrides) and a CSV download — computed on the page from `basalt-deploy audit`, nothing stored on the server.
- b05221e: Fleets (RFC 0013): `fleets` in the targets file group targets of one app; the Fleet screen plans every server first (nothing is deployed unless every plan is clean, asks nothing and has its approval), then runs `run --detach` batch by batch, follows each run to its exit code and stops at the first failure. Renaming or removing a target keeps the fleets consistent.
- c06ae8d: Deploy policies (deploy 0.13+): when only the policy blocks a plan, a reason field lets the run through as `--override`; a plan that asks for confirmation makes the deploy dialog ask for the app name, sent as `--yes`. Both are validated again before the ssh command is built.

### Patch Changes

- Updated dependencies [fc36287]
- Updated dependencies [9719460]
- Updated dependencies [23bdfb5]
- Updated dependencies [37e6fb4]
- Updated dependencies [7e610d9]
- Updated dependencies [c06ae8d]
- Updated dependencies [15e1198]
- Updated dependencies [ca217f4]
  - @basaltkit/deploy@0.13.0

## 0.6.0

### Minor Changes

- 3871980: A **Server** screen (deploy 0.12+): disk against the deploy's thresholds, memory, load, Docker's space and this app's images, with the commands that free space (never run by the page). Opening the UI while a deploy runs watches it again at once; **Run** offers it, and a refusal because that run holds the lock has **Watch that run**.

### Patch Changes

- Updated dependencies [624d4f8]
- Updated dependencies [3871980]
  - @basaltkit/deploy@0.12.0

## 0.5.2

### Patch Changes

- Updated dependencies [dc3c0c8]
- Updated dependencies [959edc9]
- Updated dependencies [da1faab]
  - @basaltkit/deploy@0.11.0

## 0.5.1

### Patch Changes

- Updated dependencies [22daaca]
  - @basaltkit/deploy@0.10.0

## 0.5.0

### Minor Changes

- e2cbfb6: An older server deploy is now explained, and each target shows which app it is. When the server's `@basaltkit/deploy` is behind a feature the page uses (commit lists 0.8.0, source 0.9.0), the version in the target bar turns amber. **Status** and **Check connection** list what is missing, give the exact `pnpm add -D @basaltkit/deploy@^…` and note that the first deploy still runs the old version. The bar and **Check connection** also show the app and its source (`github.com/acme/app (main)`) from the new `StatusResult.source`. All of this is in English and Portuguese.

### Patch Changes

- Updated dependencies [e2cbfb6]
  - @basaltkit/deploy@0.9.0

## 0.4.0

### Minor Changes

- 1eff3af: The page speaks English and Portuguese. It follows the browser's language until you pick one in the new switcher at the foot of the sidebar. The choice re-renders every screen at once and is kept as `locale` in the targets file. Catalogs use the `@basaltkit/i18n` format (`{param}`, CLDR plurals with European Portuguese rules); its import-free `@basaltkit/i18n/messages` module is copied into the page at build time, so there is no new runtime dependency. Only the page's own words are translated: the server's deploy output is shown as it came, and so is any local-server refusal outside a short, tested list of fixed sentences.

## 0.3.0

### Minor Changes

- 5f17048: Commit lists in the UI. **Plan & deploy** shows what will go out, and warns when the branch was rewritten or the commit is held. **History** shows each release's subject, and a row opens the commits it brought in (read once and cached). **Roll back** previews the commits that would leave production and lists them in the confirmation. The rollback request itself is unchanged, and the run says so if the deploy chose a different commit than the preview. Everything is rendered as text. An unavailable list, or an older `@basaltkit/deploy` on the server, is said plainly and never disables an action.

### Patch Changes

- Updated dependencies [5f17048]
  - @basaltkit/deploy@0.8.0

## 0.2.2

### Patch Changes

- Updated dependencies [d778b5f]
  - @basaltkit/deploy@0.7.0

## 0.2.1

### Patch Changes

- Updated dependencies [b53d878]
  - @basaltkit/deploy@0.6.0

## 0.2.0

### Minor Changes

- 01f5b7a: `--pair` for shared machines (RFC 0009 Q1): the browser opens the bare URL and you type an 8-character pairing code the terminal shows, so no secret passes through the opener's or the browser's command line, which other local users can read. The code has no look-alike letters, accepts any case, spaces and the dash, lasts 2 minutes and allows 5 tries before the session locks. Without a session, the page now asks for the code (a pasted launch code works too). An expired code answers 410.

## 0.1.2

### Patch Changes

- b64cfec: The package READMEs link to the new illustrated guide, [Deploying to a server](https://basaltkit-docs.pages.dev/guide/deploy) (English and Portuguese): a first server, everyday deploys from the terminal and the local UI, and troubleshooting. The `@basaltkit/deploy-ui` README also shows a screenshot of the Plan & deploy page.
- Updated dependencies [b64cfec]
  - @basaltkit/deploy@0.5.2

## 0.1.1

### Patch Changes

- a327caa: Visual redesign: the deploy UI now reads as an operations console. A fixed sidebar with the Basalt mark, the target selector and icon navigation (a top bar below 900px); a context strip on every screen with the target, a prominent PROTECTED badge, the ssh destination, the server host and the app; graphite design tokens with a full dark theme and one molten accent; cards, key/value grids, status pills, tables with sticky headers, findings with severity badges and the fix in a mono callout, empty states, and elevated dialogs that mark destructive actions. The run screen has a step timeline (running, ok, failed, skipped, no end seen) with durations, and a terminal-style log with time and source columns and warn/error tinting. Same CSP (no inline script or style, nothing loaded from elsewhere), same text-only rendering.
- Updated dependencies [d90a168]
- Updated dependencies [50499cf]
  - @basaltkit/deploy@0.5.1

## 0.1.0

### Minor Changes

- 5bec5b0: New package (RFC 0009): a local web UI for `@basaltkit/deploy` that runs on the operator's machine — `npx @basaltkit/deploy-ui@<exact version>` — listens on `127.0.0.1` only, and drives each server over the system `ssh` with the operator's own keys, agent and `known_hosts`, through the RFC 0008 machine protocol. Nothing is installed or started on the server.
  
  - Targets in the operator's config directory (`$XDG_CONFIG_HOME/basalt/deploy-targets.json`, `%APPDATA%` on Windows), a closed grammar per field, written 0600, never in the app repository.
  - Status, plan, the `.env` questions (secrets in password fields, sent once on ssh's stdin, never stored), a detached run with a live log that re-attaches from the next `seq` after a drop, cancel (the second one separately confirmed), rollback to a picked release, history.
  - Security: a one-time launch code in the URL fragment exchanged for one bearer session token, exact `Host`/`Origin`, a POST-only JSON API, strict CSP, no CORS, idle shutdown; `ssh` with `BatchMode=yes`, `StrictHostKeyChecking=yes`, no forwarding, `--` before the destination, and a remote command built from validated, single-quoted pieces running the app's lockfile-pinned `@basaltkit/deploy`.
  
  Never add it to an app's `package.json`: the deploy installs devDependencies on the server.

### Patch Changes

- 9cd8edb: Fixes from the independent review of the local UI (RFC 0009 §15):
  
  - **The server proves itself.** The session exchange also returns a server key that the page never sends. After every load, and before any `.env` answer leaves the page, the server must answer a fresh nonce with `HMAC-SHA256(serverKey, …)`. A process that takes the port after the UI stopped gets no answer. When the server is gone or fails the proof, the page empties its forms, forgets the `sessionStorage` session (Quit does too) and says so.
  - **Targets file ownership.** The file is refused when another user owns it, or when any directory up to `/` is owned by another user (root excepted) or writable by others without the sticky bit. Saves are checked the same way. `run`, `env` and `rollback` carry the target the confirmation showed, and if the file changed since, the server answers 409 and sends nothing.
  - **Windows.** `ssh.exe` and `rundll32.exe` are resolved to absolute paths, so a planted binary in the current folder is never run. ssh and the opener start in the home directory on every OS.
  - **Cancel.** The first cancel is sent as `cancel --first-only`. When the server says the run was already cancelled (from a terminal or an earlier UI session), the page asks for the second confirmation instead of sending the immediate signal.
  - **Attach.** A stream cut mid-line is resumed from the last complete event instead of being reported as corrupt. Re-attaching after a run has ended finishes at once with the run's exit code, where it used to reconnect for up to 10 minutes, and the page then offers only a replay.
  - **Idle shutdown** waits for a command still in flight, such as a slow plan or a run that is detaching, not only for open streams.
  - Destructive dialogs open with focus on *Cancel*. A resumed step whose start came before the resume point is named by its id.
- Updated dependencies [9cd8edb]
- Updated dependencies [d9bea2b]
- Updated dependencies [5ef14ee]
- Updated dependencies [3ebf5be]
- Updated dependencies [7490752]
  - @basaltkit/deploy@0.5.0
