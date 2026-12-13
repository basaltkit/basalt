---
'@basaltkit/ai': minor
---

`ai:doctor` drops two false positives found by the BasaltKit skill acceptance test.

- `prisma-lazy-boot` no longer fires when `src/app.ts` registers `prismaPlugin({ assertMigrated })` (`true` or an options object): the plugin queries the database during `boot()`, so an unreachable or unmigrated database already fails the start. Its fix now names that option instead of `container.get(PRISMA)`, a token that does not exist. New `AppFileInfo.dbCheckedAtBoot`.
- `fastify-logger-off` is retired, with its `ai:fix` entry: since `@basaltkit/fastify` 1.9 the adapter reports failed requests even with Fastify's logger off (console), and from 3.2 with logger 1.4 they go to the app's `LOGGER` with `requestId`. Its premise ("500s stay silent") no longer holds on any supported version. `insecure-app-secret` is now the only auto-fixable rule.
