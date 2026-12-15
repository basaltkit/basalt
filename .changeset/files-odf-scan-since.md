---
'@basaltkit/files': minor
---

Type detection and antivirus rollout (LexFirma round 3):
- The sniffer recognises OpenDocument (odt/ods/odp/…) by its `mimetype` entry.
- An office document whose parts lie past the 64 KiB window is stored under its declared type when the window holds no end of the archive (`isUndecidedZipDocument`). Before, it was refused as "a ZIP". A ZIP seen whole with no office parts is still refused.
- `requireScan: { since }` gates only files uploaded from that date, so an existing app can switch the antivirus on without locking its archive.
- `filesPlugin({ scanFailure: 'delete' })` removes an upload the scanner could not judge (`file:scan-failed` reports `deleted: true`).
