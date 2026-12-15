---
'@basaltkit/files': minor
---

Each upload now decides what the scan does with it: `upload(…, { scan })`, and `fileRoutes({ scan: 'reject' })` for `POST /files`.

- **`'reject'`** scans before `upload()` returns:
  - not clean → `FileRejectedInfectedError` (422 `FILE_INFECTED`);
  - the scanner cannot judge → `FileScanUnavailableError` (503 `FILE_SCAN_UNAVAILABLE`).

  Either way nothing is kept, and neither `file:uploaded` nor `file:deleted` is emitted. It needs a `scanner`.
- **`'skip'`** does not scan, for bytes the server produced itself, such as a sealed PDF. The file is recorded as clean with `scan.detail: 'skipped'`, so `requireScan` serves it. Never use it for bytes a client sent.
- **Default (no `scan`):** the upload succeeds whatever the scanner says, as before. `upload()` now returns the record **with** its verdict (`metadata.scan`, `scannedAt`); before, it returned the record from before the scan.

The scan moved from a `file:uploaded` listener in `filesPlugin` into `Files`, so `new Files({ scanner, scanFailure })` scans too. The default mode keeps its event order: `file:uploaded` first, then `file:scanned` or `file:scan-failed`.
