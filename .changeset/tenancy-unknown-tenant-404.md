---
'@basaltkit/tenancy': minor
---

An authoritative resolver that names a tenant by id that does not exist (`nosuch.example.com`, `/t/nosuch/...`) now gets 404 `TENANCY_NOT_RESOLVED` on every route, `meta.tenant: false` and `'never'` included. Before, those routes fell through to the central plane, so `POST /auth/login` on `nosuch.<apex>` signed platform staff in (BK-U02). New: `tenancyPlugin({ unknownTenant: 'not-found' | 'central' })` (`'central'` restores the old behaviour), `subdomainResolver({ base, exclude })` for the platform's own subdomains (`admin`, `api`), and `Tenancy.resolveClaim()`. Protective default shipped in a minor. **Impact:** an app serving its own hosts as `<name>.<base>` (e.g. `admin.example.com`) must list them in `exclude`.
