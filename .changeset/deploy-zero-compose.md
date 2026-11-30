---
'@basaltkit/deploy': minor
---

Zero-downtime for compose (RFC 0012 phase 2): `compose({ zeroDowntime: true })` writes `<stateDir>/compose.zero.yml` with `<service>-blue`/`-green` extending the upstream service (no port, `/run/basalt/<app>` mounted, the listen preload in `NODE_OPTIONS`), brings the other services up with `--no-deps`, recreates only the idle colour, checks it on its socket, moves `current.sock`, then stops the old colour — and the original service once the proxy targets the socket. `container_name` on the upstream service is refused in preflight. The listen preload now acts wherever `BASALT_LISTEN_SOCKET` is set and makes the socket 0666 inside its 2750 directory.
