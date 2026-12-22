---
'@basaltkit/storage-s3': patch
---

`putStream` with a `contentLength` no longer takes the process down when the body fails part-way. A client that hangs up, or a body longer or shorter than declared, used to raise an `error` event that nothing listened for, both on the source and on the SDK's own chunked-encoding wrapper, so Node exited (or, under an `uncaughtException` handler, the call hung). The SDK now reads a relay that never carries an error; when the source fails, the request is cancelled and the call rejects with the source's error (`STORAGE_CONTENT_LENGTH_MISMATCH`, 400, for a length mismatch). S3's own errors (403, 5xx) are still reported as they are. The source is now destroyed when the call settles, including when S3 refuses the upload. Default checksum behaviour is unchanged.
