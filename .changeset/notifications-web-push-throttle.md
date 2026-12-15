---
'@basaltkit/notifications': minor
'@basaltkit/notifications-prisma': minor
---

Web Push, a throttle per recipient, and the tenant on the send hooks. `webPushChannel({ vapid, subscriptions })` delivers to the recipient's browsers with the Web Push protocol — payload encrypted per RFC 8291 (`aes128gcm`, checked against the RFC's test vector), requests signed with VAPID (RFC 8292), Node's `crypto` only; a subscription the push service reports gone is dropped. `pushSubscriptionRoutes()` serves the VAPID key and saves/removes the session user's subscriptions, refusing any endpoint that is not a known push service over https (the server posts to it). `generateVapidKeys()` makes a key pair; `prismaPushSubscriptionStore()` (new `PushSubscription` model) keeps them durable. A definition's `throttle: { windowMs, key? }` sends at most once per recipient and channel within the window, reported as `throttled`. `notification:sent` and `notification:failed` carry `tenantId`, captured at `notify()` so a queued delivery keeps it.
