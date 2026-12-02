---
'@basaltkit/deploy': patch
'@basaltkit/deploy-ui': patch
---

The server's environment, as Forge shows it. `metrics` (and `--json` as `environment`) now says what the server runs the app with: the `node` on PATH and where it comes from (nvm, system, volta, fnm, asdf), the package manager, pm2 and the Node each of this app's processes runs with, Docker (rootless, compose, docker group), the proxy, the OS, the server's addresses, what the domain resolves to, the zero-downtime state and the certificate — in the same call, no extra round trip, no public-IP lookup. Two new warnings: pm2 running the app with another Node than the build, and zero-downtime on while the proxy still targets the TCP port. `plan` prints the same environment line first. deploy-ui: an **Environment** card on the Server screen.
