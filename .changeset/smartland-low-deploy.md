---
'@basaltkit/deploy': minor
---

SmartLand deploy gaps:

- `pm2({ processes: [{ name, script, port, health? }] })` (BK-019) runs more Node servers of the checkout, such as a Next frontend beside the API, each as `<app>-<name>` with its own `PORT`. Every release and rollback restarts them all, and the health step checks each one's `health` path (default `/`, `false` skips). Not with `zeroDowntime` yet.
- C1 checks every process's port, and the vhosts of `apache({ managed: false })` may proxy to any of them (BK-021).
- Typing (BK-020): an untyped `dockerInfra()`/`external()` inside an untyped `defineDeploy()` no longer fails with TS2322 under an app's strict tsconfig, and the new `PrefixedEnv<typeof env, 'PREFIX', fallback>` names the `.env` keys of an env that `defineEnv` reads under a prefix.
