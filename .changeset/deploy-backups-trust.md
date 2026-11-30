---
'@basaltkit/deploy': minor
---

Backups you can trust: every dump is read back (`pg_restore --list`, where it was made) before migrating — `backup.verify`, on by default; `backup.offsite` copies each dump to any S3 API (keys in `deploy.env`, streamed, SigV4) and fails closed unless `required: false`; `basalt-deploy restore-drill [--dump=<file>]` restores the newest dump into a scratch database, counts its tables and drops it, under the lock and recorded in the audit log (`kind: 'drill'`).
