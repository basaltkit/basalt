---
'@basaltkit/generator': minor
---

- `basalt make:crud <Model>` (BK-014): the `make:resource` vertical for a Prisma model that already exists, from the model's own fields — same templates, editable files, nothing at runtime; the schema is never written. Refuses a model the templates cannot keep (no `id String @id`, no timestamps, `--tenant=column` without `tenantId`) and lists the fields it leaves out.
- `basalt prisma:fields` (BK-015): writes a typed `MODEL_FIELDS` module from the schema, with `--check` for CI.
- `parsePrismaSchema()`: the schema parser behind both, shared with `@basaltkit/ai` — multi-file schemas, braces inside strings, one-line models.
- `make:resource` output is unchanged.
