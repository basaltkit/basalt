---
'@basaltkit/files-prisma': patch
---

`PrismaFilesClient` now accepts a real generated `PrismaClient` without a cast (with `strictNullChecks`). Instantiated through an `any` argument, the generated `aggregate` returns `_sum` and `size` as optional; the interface required them, so `prismaFilesStore(prisma)` — the documented call — failed to compile. A type test now checks a client shaped like the generated one.
