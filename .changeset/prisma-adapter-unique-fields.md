---
'@basaltkit/prisma': patch
---

`prismaErrorMapper` names the fields of a unique violation (`409 DB_UNIQUE_VIOLATION`, `details.fields`) with driver adapters too (`@prisma/adapter-pg`, …). They leave `meta.target` empty and report the columns under `meta.driverAdapterError.cause.constraint.fields` (LexFirma round 3).
