import { createToken, definePlugin } from '@basaltkit/core'
import { MAILER } from '@basaltkit/mailer'
import {
  InAppChannel,
  MailChannel,
  MemoryInAppStore,
  type InAppStore,
  type NotificationChannel,
} from './channels.js'
import { Notifier, type ThrottleStore } from './notifier.js'
import { NotificationPreferences, MemoryPreferenceStore, type PreferenceStore } from './preferences.js'
import { Digest, MemoryDigestStore, type DigestStore } from './digest.js'

export {
  defineNotification,
  NotificationValidationError,
  type Notifiable,
  type NotificationDefinition,
  type NotificationSchema,
} from './definition.js'
export {
  channel,
  InAppChannel,
  MailChannel,
  MemoryInAppStore,
  RecipientEmailMissingError,
  type NotificationChannel,
  type InAppStore,
  type InAppNotification,
  type InAppPruneOptions,
  type InAppMessage,
  type MailChannelMessage,
  SmsChannel,
  whatsappChannel,
  RecipientPhoneMissingError,
  SmsMessageEmptyError,
  type ChannelReceipt,
  type SmsSendInput,
  type SmsTemplate,
  type SmsSender,
  type SmsMessage,
  type SmsChannelOptions,
} from './channels.js'
export {
  Notifier,
  UnknownChannelError,
  MissingRendererError,
  LegacyAllowedOverrideError,
  type Delivery,
  type DeliveryReport,
  type NotifierOptions,
  MemoryThrottleStore,
  type ThrottleStore,
} from './notifier.js'
export {
  NotificationPreferences,
  MemoryPreferenceStore,
  type PreferenceStore,
  type NotificationPreference,
} from './preferences.js'
export {
  Digest,
  MemoryDigestStore,
  type DigestStore,
  type DigestItem,
  type DigestBatch,
  type DigestOptions,
} from './digest.js'

declare module '@basaltkit/core' {
  interface BasaltHooks {
    /** `tenantId`: the tenant the notification was sent for (absent without tenancy). */
    'notification:sent': { notification: string; channel: string; recipientId: string; tenantId?: string; providerId?: string }
    'notification:failed': {
      notification: string
      channel: string
      recipientId: string
      tenantId?: string
      error: unknown
    }
  }
}

// Defined in `./tokens.js` so `routes.ts` can import them without going through
// this barrel — which re-exports the routes, closing a cycle that broke the
// package's import entirely.
//
// Imported as well as re-exported: `export … from` does not bind the names
// locally, and this module uses `IN_APP` and the others below.
export { NOTIFIER, IN_APP, PREFERENCES } from './tokens.js'
import { NOTIFIER, IN_APP, PREFERENCES } from './tokens.js'
export const DIGEST = createToken<Digest>('notifications:digest')

export interface NotificationsPluginOptions {
  /** Extra channel drivers (sms, push, whatsapp, custom). */
  channels?: NotificationChannel[]
  /** In-app store. Default: memory. Pass false to disable the inApp channel. */
  inApp?: InAppStore | false
  /** Persistable per-user opt-outs. Provide a store (or `true` for in-memory) to enable the PREFERENCES token. */
  preferences?: PreferenceStore | true
  /** Digest batching. Provide a store (or `true` for in-memory) to enable the DIGEST token. */
  digest?: DigestStore | true
  /**
   * Where definitions' `throttle` windows are remembered. Default: in memory,
   * one process — give a shared store (Redis, the database) when several send.
   */
  throttle?: ThrottleStore
}

export function notificationsPlugin(options: NotificationsPluginOptions = {}) {
  return definePlugin({
    name: 'basalt:notifications',
    register({ container, hooks }) {
      const inAppStore = options.inApp === false ? undefined : (options.inApp ?? new MemoryInAppStore())
      if (inAppStore) {
        container.singleton(IN_APP, () => inAppStore)
      }

      const preferences = options.preferences
        ? new NotificationPreferences(options.preferences === true ? new MemoryPreferenceStore() : options.preferences)
        : undefined
      if (preferences) container.singleton(PREFERENCES, () => preferences)

      if (options.digest) {
        const digest = new Digest({ store: options.digest === true ? new MemoryDigestStore() : options.digest })
        container.singleton(DIGEST, () => digest)
      }

      container.singleton(NOTIFIER, () => {
        const channels: NotificationChannel[] = [...(options.channels ?? [])]
        if (inAppStore) channels.push(new InAppChannel(inAppStore))
        // Bridge the mail channel automatically when the mailer is present.
        if (container.has(MAILER)) channels.push(new MailChannel(container.get(MAILER)))
        return new Notifier({ channels, hooks, ...(preferences ? { preferences } : {}), ...(options.throttle ? { throttle: options.throttle } : {}) })
      })
    },
  })
}

export {
  inAppRoutes,
  NotificationNotFoundError,
  type InAppRoutesOptions,
} from './routes.js'
export {
  webPushChannel,
  generateVapidKeys,
  encryptPayload,
  vapidJwt,
  isAllowedPushEndpoint,
  KNOWN_PUSH_SERVICES,
  MemoryPushSubscriptionStore,
  WebPushEndpointRefusedError,
  WebPushPayloadTooLargeError,
  WebPushDeliveryError,
  type PushSubscriptionRecord,
  type PushSubscriptionStore,
  type VapidKeys,
  type WebPushMessage,
  type WebPushChannelOptions,
} from './web-push.js'
export { pushSubscriptionRoutes, type PushSubscriptionRoutesOptions } from './push-routes.js'
