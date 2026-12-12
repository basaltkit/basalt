---
'@basaltkit/queue-bullmq': minor
---

Declare `ioredis` as a peer dependency (BK-U11). BullMQ 6 made `ioredis` optional, so an app that installed only `bullmq` failed on the first queue with "BullMQ could not load the optional 'ioredis' package". Install it alongside: `pnpm add @basaltkit/queue-bullmq bullmq ioredis`.
