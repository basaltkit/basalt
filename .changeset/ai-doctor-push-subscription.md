---
'@basaltkit/ai': patch
---

`ai:doctor` knows the new `PushSubscription` model of `@basaltkit/notifications-prisma` (keyed by recipient, untenanted by design) and does not flag it as a model missing `tenantId`.
