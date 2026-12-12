---
'@basaltkit/deploy': minor
---

- Security headers on the managed Apache vhost (BK-U19): `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` and `Referrer-Policy: strict-origin-when-cross-origin`, as `Header setifempty` so the API's own headers win. `apache({ headers })` adds (a CSP), changes or (`false`) drops them; names and values are validated in the config and again by root. No free-form Apache lines: they would be root-equivalent. An installed vhost shows a diff on the next deploy until `install` rewrites it.
- `migrate.central: { config: 'prisma/prisma.config.ts' }` runs `prisma migrate deploy --config <file>` (BK-U03), for two planes where the root config only drives `prisma generate`.
