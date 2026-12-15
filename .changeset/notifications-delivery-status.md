---
'@basaltkit/notifications': minor
---

Delivery status and WhatsApp templates (LexFirma round 3):
- `SmsSender.send()` may return `{ id }`. The report's `sent` entry and `notification:sent` carry it as `providerId`. `NotificationChannel.send` may return a `ChannelReceipt`.
- `SmsChannel` / `whatsappChannel` take `statusCallback` (a URL or a function) and messages take `template: { name, language?, variables? }`. Both are passed to the sender (`SmsSendInput`). A message with neither body nor template throws `SmsMessageEmptyError`.
- `notificationsPlugin({ throttle })` accepts a shared `ThrottleStore`.
- `inAppRoutes({ dates: 'iso' })` writes `at` and `readAt` as ISO strings. The default is still epoch milliseconds.
