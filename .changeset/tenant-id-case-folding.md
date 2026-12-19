---
"@basaltkit/tenancy": minor
---

**A tenant id in another case resolves (BK-006).** Tenant ids are lowercase by grammar, so `X-Tenant-ID: ACME` or `/t/Acme/` named no tenant at all. An id that the grammar refuses only because of its case is now folded before the lookup, as an oddly-cased Host already was: those requests resolve tenant `acme`. Folding only happens when the raw id is refused, so a custom `validateTenantId` that admits mixed-case legacy ids keeps them exact, and an id outside the grammar is still never sent to the source.
