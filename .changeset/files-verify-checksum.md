---
'@basaltkit/files': minor
---

Download integrity (LexFirma E20): `filesPlugin({ verifyDownloads: true })` (or per call `download(id, tenant, { verify: true })` / `downloadStream`) compares the bytes with the SHA-256 recorded at upload — a mismatch throws `500 FILE_INTEGRITY_FAILED` (`FileIntegrityError`) or breaks the stream at its end, and emits `file:integrity-failed`. `files.verify(id)` re-hashes a stored file for a scheduled sweep (`ok` / `mismatch` / `unverifiable`). Off by default.
