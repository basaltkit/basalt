---
'@basaltkit/deploy': patch
---

`status` carries the app's public links (`links`: app, API, health check, tenants' pattern) behind a proxy. Zero-downtime messages: the switch names the compose colour (`api-blue`, not the pm2 process name), and with unmanaged Apache vhosts the "proxy still targets the TCP port" warning names the vhosts and the socket line to put in them instead of pointing at install.
