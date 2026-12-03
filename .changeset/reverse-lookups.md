---
'@basaltkit/permissions': minor
'@basaltkit/permissions-prisma': minor
'@basaltkit/permissions-sqlite': minor
---

Reverse lookups: `gate.usersWithPermission(permission, { scope? })` and `gate.usersWithRole(role, { scope? })` answer "who holds this?" — for notifications, admin screens and last-owner guards — instead of every app querying the grant tables by hand. `usersWithPermission` honours roles, the role catalogue, wildcards, live temporary grants and live delegations, confirming each candidate with the same rules as `can()`; `superAdmin` and policies are out of scope. Backed by a new optional `AccessStore.listUsers(scope, { role? })`, implemented by the memory, Prisma and SQLite stores; a custom store without it keeps working for every check.
