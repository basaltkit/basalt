---
'@basaltkit/backup': minor
---

`restore(id, url, { skipPrivileges: true })` runs `pg_restore --no-acl` (BK-U26): the dump's GRANT/REVOKE and `ALTER DEFAULT PRIVILEGES` are not replayed, so a restore drill can run as a role that is not the database's owner.
