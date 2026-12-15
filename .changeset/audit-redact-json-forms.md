---
'@basaltkit/audit': patch
---

The redactors keep values that only have a JSON form. `defaultAuditRedactor`, `redactSensitive` and `redactSensitiveAndPii` walked a `Date` key by key and stored `{}`; they now store what `toJSON()` gives (the ISO string for a date, `null` for an invalid one, the string of a Prisma `Decimal`), and a `bigint` becomes its decimal string instead of making the store's `JSON.stringify` throw.
