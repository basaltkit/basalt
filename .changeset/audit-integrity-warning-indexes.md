---
'@basaltkit/audit': minor
'@basaltkit/audit-prisma': minor
'@basaltkit/audit-sqlite': minor
---

Audit in production says when it cannot be verified, and reads by period or actor are indexed.

- `auditPlugin` with no `integrity` option logs a boot warning when `NODE_ENV=production` (BK-U10): the trail is written without a hash chain. Set `integrity`, or `integrity: 'none'` to keep a plain trail and silence it.
- The audit-prisma schemas (PostgreSQL and MySQL) add `@@index([at])` and `@@index([actorId, at])` (BK-U20); existing installs pick them up with their next migration (`basalt prisma:sync`, then `prisma migrate dev`). audit-sqlite's `migrate()` adds `idx_audit_at` and `idx_audit_actor`.
