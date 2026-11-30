# RFC 0012 — `basalt-deploy`: zero-downtime releases over a unix socket

- **Status:** Accepted — phase 1 (pm2, Apache, Caddy, install) implemented; phase 2 (compose) to follow
- **Author:** Marcio Zebedeu
- **Date:** 2026-11-30
- **Affects:** `@basaltkit/deploy` (runtime release, health, proxy rendering and checks, install)
- **Builds on:** RFC 0006 (pipeline, proxies written by root only), RFC 0011 (policies, audit)
- **Non-negotiables honoured:** the deploy never reloads or rewrites the proxy (root's); the app needs no code change; a release that fails its health check never serves a request; every step can be undone by the deploy alone

---

## 0. Why

`pm2 restart` stops the process, then starts it; `compose up -d` recreates the
container. Both leave a gap of seconds in which the proxy answers 502, and a
release that fails its health check has already taken the traffic down before
it is rolled back.

## 1. The design

```
Apache / Caddy ──▶ /run/basalt/<app>/current.sock ──symlink──▶ blue.sock ◀── <app>-api-blue
                                                                green.sock ◀── <app>-api-green
```

- `runtime: pm2({ …, zeroDowntime: true })`.
- The proxy targets **one path that never changes**: `current.sock`, a symbolic
  link in `/run/basalt/<app>/`. Root writes the proxy once (install); after
  that the deploy only moves the link, which needs no privilege and is atomic
  (a new link, then `rename(2)` over the old one).
- **Two colours.** A release starts the colour that is not serving
  (`<name>-blue` / `<name>-green`, the other one keeps serving), checks its
  health **on its own socket**, then moves the link. Apache opens a new
  connection per request on a unix socket (`disablereuse=on`), so the next
  request reaches the new release. After the verify step and the record, the
  old colour gets `drainSeconds` (default 10) to finish what it was serving,
  and is stopped.
- **A failed release never serves.** Its health check fails before the link
  moves: the new colour is stopped, the code put back, and the old colour never
  stopped serving. A failure after the move (the verify step) moves the link
  back first — a rollback in one `rename`.
- **No app change.** The preload the deploy already gives pm2 processes
  (`NODE_OPTIONS`, RFC 0007 `loadEnv`) turns the app's `listen(PORT)` into a
  `listen('/run/basalt/<app>/<colour>.sock')`, makes the socket `0660`, and,
  when `current.sock` is missing (after a reboot: `/run` is a tmpfs), points it
  at itself.
- **Permissions.** Install writes `/etc/tmpfiles.d/basalt-<app>.conf`:
  `d /run/basalt/<app> 2750 <user> <proxy group>` (`www-data` for Apache,
  `caddy` for Caddy). The app user creates the sockets; the setgid directory
  gives them the proxy's group; the proxy can connect and nothing else can.

## 2. Moving an existing app over, without a gap

1. Set `zeroDowntime: true`; `install-plan`, then the root command. Install
   creates `/run/basalt/<app>` (tmpfiles.d) and, with no `current.sock` yet,
   keeps the proxy on the TCP port.
2. Deploy. The proxy still targets the port, so the legacy process `<name>`
   keeps serving; the new colour starts on its socket and `current.sock` is
   created. The deploy says what comes next.
3. `install-plan` and the root command again: install sees `current.sock` and
   writes the vhost (or Caddy site) with the socket. One reload: the next
   request goes to the socket. The next deploy deletes the legacy process.

An unmanaged vhost (`apache({ managed: false })`) changes its `ProxyPass` lines
by hand at step 3; `basalt-deploy vhost` prints them.

## 3. What it does not do (yet)

- **compose** — phase 2: the upstream service in two colours from a generated
  override file, the socket directory bind-mounted.
- `caddy({ onDemandTls })`: Caddy's `ask` endpoint is an HTTP URL, so it needs
  the TCP port; refused with `zeroDowntime` until phase 2.
- Two releases of the code run side by side for `drainSeconds`. Migrations
  already had to keep the previous release working (`destructive` exists for
  the ones that cannot); nothing new there.
