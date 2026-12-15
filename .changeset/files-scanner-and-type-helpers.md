---
'@basaltkit/files': minor
---

A scanner for the quarantine, and the type helpers made public. `filesPlugin({ scanner })` scans every upload as it lands and records the verdict; `clamavScanner()` is a `FileScanner` over ClamAV's daemon (`zINSTREAM`, no client library); `scanFile()` rescans one stored file. A scanner that cannot judge never fails the upload and never marks it clean — the file stays unscanned and `file:scan-failed` is emitted. `isCompatibleType` and `isSignatureType`, the rules the sniffer applies, are now exported.
