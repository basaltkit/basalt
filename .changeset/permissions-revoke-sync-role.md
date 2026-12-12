---
'@basaltkit/permissions': minor
'@basaltkit/permissions-prisma': minor
'@basaltkit/permissions-sqlite': minor
---

Revoke and sync a role's permissions (BK-U15), and reach the access store from the container (BK-U09).

- `gate.revokeFromRole(role, permissions, scope?)` removes permissions from a role and emits the new `permission:revoked` hook (captured by `auditPlugin`).
- `gate.syncRole(role, permissions, scope?)` makes the stored role match a declared list — grants what is missing, revokes what is not declared — and returns `{ granted, revoked }`.
- `AccessStore.revokeFromRole?` is a new optional method, implemented by `MemoryAccessStore`, `prismaAccessStore` (needs `deleteMany` on the role-permission model, which every generated client has) and `sqliteAccessStore`. A custom store without it makes both Gate calls throw a `TypeError` naming the method.
- `permissionsPlugin` registers its store as `ACCESS_STORE`, so a seed or a command reaches the same instance.
