---
'@basaltkit/audit': minor
---

`createAuditRedactor({ allowKeys })` (LexFirma E11): the default secret scrubber with exceptions — exact key names or a predicate (`mfaWaived`, `authorName`) stay readable while every other secret-looking key is still masked; prototype keys are masked regardless. `createPiiMinimizingRedactor({ key, allowKeys })` and `redactSensitive(value, depth, { allowKeys })` take the same option.
