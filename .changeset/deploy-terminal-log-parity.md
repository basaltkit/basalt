---
'@basaltkit/deploy': patch
---

A run from a terminal logs like a run from the UI: a tool's streamed output (a build, `compose up`) reaches the run log too, line by line, and is shown on the terminal as it comes; and the app's name is never redacted, even when a `.env` key holds it (an S3 access key that defaulted to it hid every "mukanda" in the log), as `--json` already did.
