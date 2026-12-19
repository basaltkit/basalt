---
'@basaltkit/generator': minor
---

`basalt-generate prisma:fields` (BK-023): the package's own bin runs `prisma:fields` without loading the app, so an app that imports the generated module can create it in a clean checkout (`postinstall`, `db:generate`, a first deploy).
