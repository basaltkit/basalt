---
'@basaltkit/http': minor
'@basaltkit/auth': minor
'@basaltkit/teams': minor
'@basaltkit/permissions': minor
---

Meta on routes you did not write. `withRouteMeta(routes, meta, { override? })` in `@basaltkit/http` adds meta to a package's routes **as defaults**: a key the route declares itself is kept, so `{ tenant: false }` over `authRoutes()` cannot silently open a route the package later adds with `tenant: true` — which is what mapping the array and spreading `meta` by hand did. A function `(route) => meta | undefined` decides per route. `authRoutes`, `mfaRoutes`, `apiKeyRoutes`, `teamRoutes` and `accessRoutes` take the same thing as `{ meta }`.
