---
'@basaltkit/prisma': minor
---

A P2002 that names only its index now gets `details.fields`. Through `@prisma/adapter-pg`, PostgreSQL reports `constraint: { index: 'clients_clientNumber_key' }` with no columns, so the 409 carried no `details.fields`.

`prismaPlugin` now reads the fields back from the index name. It uses Prisma's default constraint name, `<table>_<columns>_key`, and the data model of the clients it hands out: the table from `@@map` or the model name, and the fields by name. That covers `@unique` and `@@unique` on columns without `@map`.

Anything it cannot read with certainty stays without `details.fields`, never with a wrong one:
- a `map:` name;
- a mapped column;
- a name cut at 63 characters;
- a name that splits into fields in two ways.

New exports: `createPrismaErrorMapper({ uniqueIndex })`, `UniqueIndexes` and the `UniqueIndexLookup` type.
