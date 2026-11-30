---
'@basaltkit/deploy': patch
---

Zero-downtime under compose works with real images: each colour keeps the app's port open inside its own container too (`BASALT_LISTEN_KEEP_PORT`), so container healthchecks and `<service>:<port>` calls keep working; a colour that runs as its own user (`USER app`, rootful Docker) gets the socket directory's group (`group_add`) to create its socket, and install makes `/run/basalt/<app>` 2770.
