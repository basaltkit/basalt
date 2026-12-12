---
'@basaltkit/prisma': minor
'@basaltkit/ai': minor
'@basaltkit/ai-mcp': patch
---

Never `prisma db push` (BK-U04): an app that boots with `assertMigrated` refuses a database without migration history. `basalt prisma:sync` now suggests `prisma migrate dev` (with each plane's `--config` when it has one), `--migrate` uses that config too, and `--push` is refused. `basalt ai:make --migrate` / `--yes` and the MCP `basalt_make { migrate: true }` run `prisma migrate dev --name add_<models>` + `prisma generate` instead of `db push`. New export `runPrismaMigrate(baseDir, name)`; `runPrismaPush` is deprecated and now does the same.
