---
'@basaltkit/events': minor
---

`Outbox.relay()` drains the outbox with the configured dispatch (BK-U12). `OutboxOptions` gains `dispatch` and `batchSize`; `outboxPlugin` passes its own dispatch, so a command, a test or a shutdown hook calls `app.container.get(OUTBOX).relay()` instead of repeating the delivery logic. `flush(dispatch?)` now defaults to the configured dispatch, and rejects with a `TypeError` when there is none.
