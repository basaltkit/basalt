---
'@basaltkit/prisma': minor
---

`modelFields(client, model)` and `runtimeModels(client)` (BK-015): a model's fields and table as the generated client describes them. The one module that reads Prisma's internal `_runtimeDataModel` — the P2002 field mapping now goes through it too. Prisma 7's data model carries no `isRequired`/`isList`, so those stay `undefined` instead of being guessed; a client with no data model throws `PRISMA_DATA_MODEL_UNAVAILABLE`, pointing at `basalt prisma:fields`.
