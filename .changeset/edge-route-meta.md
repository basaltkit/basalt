---
'@basaltkit/http': minor
'@basaltkit/fastify': minor
'@basaltkit/express': minor
'@basaltkit/hono': minor
---

Edge routes can declare meta. `HTTP_SERVER.addRoute(method, url, handler, meta?)` takes a fourth argument; with it the route is an ordinary route on every adapter — it runs the request pipeline (enrichers, guards, tenancy), its guard keys are checked at boot, and it is listed in `http:routes` (`basalt routes`). Without it nothing changes: the route is mounted bare, as probes need. `openapiPlugin({ meta })` and `metricsPlugin({ meta })` pass it through, so `/openapi.json` or `/metrics` can sit behind `{ auth: true }`.
