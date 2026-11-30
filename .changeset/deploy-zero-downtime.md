---
'@basaltkit/deploy': minor
---

Zero-downtime releases for pm2 (RFC 0012): `pm2({ zeroDowntime: true })` runs the app in two colours on unix sockets in `/run/basalt/<app>`; a release starts the idle colour, checks it on its own socket, then moves the `current.sock` link the proxy targets (atomic `rename`), drains and stops the old one. A failed health check never serves; a verify failure moves the link back. No app change: the pm2 preload turns `listen(PORT)` into the socket. Install declares the socket directory to systemd-tmpfiles and writes the vhost/Caddy site with the socket once a release listens there; `basalt-deploy vhost` prints the socket lines for unmanaged vhosts.
