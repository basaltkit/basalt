import { BasaltError, tryCtx, type HookBus } from '@basaltkit/core'
import type { ChannelReceipt, NotificationChannel } from './channels.js'
import type { NotificationPreferences } from './preferences.js'
import {
  validateNotificationData,
  type Notifiable,
  type NotificationDefinition,
} from './definition.js'

export class UnknownChannelError extends BasaltError {
  constructor(channel: string, notification: string) {
    super(
      'NOTIFICATION_UNKNOWN_CHANNEL',
      `Notification "${notification}" targets channel "${channel}", but no such channel driver is registered.`,
    )
  }
}

/**
 * The preferences object still defines `allowed()`, which the `Notifier` no
 * longer consults (`@basaltkit/notifications` 2.0). Refused rather than
 * ignored, so quiet hours or a compliance block written there are never
 * silently dropped: move the logic into `preference()`.
 */
export class LegacyAllowedOverrideError extends BasaltError {
  constructor() {
    super(
      'NOTIFICATION_ALLOWED_OVERRIDE_REMOVED',
      'NotificationPreferences.allowed() is no longer consulted by the Notifier: move this logic into preference() ' +
        '(return false to block, true to send, undefined for no stated preference).',
    )
  }
}

export class MissingRendererError extends BasaltError {
  constructor(channel: string, notification: string) {
    super(
      'NOTIFICATION_MISSING_RENDERER',
      `Notification "${notification}" targets channel "${channel}" but defines no via.${channel} renderer.`,
    )
  }
}

/** A rendered, ready-to-send unit — what travels through the queue. */
export interface Delivery {
  notification: string
  channel: string
  recipient: Notifiable
  message: unknown
  /**
   * The tenant the notification was sent for, captured at `notify()` time so a
   * queued delivery still knows it when a worker runs it outside the request.
   */
  tenantId?: string
}

/**
 * Remembers the last delivery per throttle key. `hit` returns `true` (and
 * records it) when the key was NOT hit within `windowMs` — the delivery may go.
 * The default lives in memory; give a shared one (Redis, the database) when
 * several processes send.
 */
export interface ThrottleStore {
  hit(key: string, windowMs: number, now: number): Promise<boolean>
}

export class MemoryThrottleStore implements ThrottleStore {
  private readonly last = new Map<string, number>()
  async hit(key: string, windowMs: number, now: number): Promise<boolean> {
    const previous = this.last.get(key)
    if (previous !== undefined && now - previous < windowMs) return false
    this.last.set(key, now)
    // Bounded: drop entries whose window has long passed.
    if (this.last.size > 10_000) {
      for (const [k, at] of this.last) if (now - at >= windowMs) this.last.delete(k)
    }
    return true
  }
}

export interface DeliveryReport {
  /** `providerId` when the channel reported one and the delivery was not queued. */
  sent: { channel: string; providerId?: string }[]
  failed: { channel: string; error: unknown }[]
  /** Channels skipped by recipient preference. */
  skipped: string[]
  /**
   * Channels skipped by the definition's `throttle` window. Present only when
   * one was, so a report compared whole keeps its pre-throttle shape.
   */
  throttled?: string[]
}

export interface NotifierOptions {
  channels: NotificationChannel[]
  hooks?: HookBus
  /** Persistable per-user opt-outs (notification × channel). Consulted before sending. */
  preferences?: NotificationPreferences
  /** Where `throttle` windows are remembered. Default: in memory. */
  throttle?: ThrottleStore
  now?: () => number
}

/** The tenant of the current context, if any — read without importing tenancy. */
const contextTenantId = (): string | undefined => {
  const id = (tryCtx()?.['tenant'] as { id?: unknown } | undefined)?.id
  return typeof id === 'string' ? id : undefined
}

export class Notifier {
  private readonly channels = new Map<string, NotificationChannel>()
  private readonly hooks: HookBus | undefined
  private readonly preferences: NotificationPreferences | undefined
  private enqueue: ((delivery: Delivery) => Promise<void>) | undefined
  private readonly throttleStore: ThrottleStore
  private readonly now: () => number

  constructor(options: NotifierOptions) {
    for (const channel of options.channels) this.channels.set(channel.name, channel)
    this.hooks = options.hooks
    // `allowed()` left the base class in 2.0; one still present on the object
    // is a subclass override the Notifier would otherwise skip in silence.
    if (typeof (options.preferences as { allowed?: unknown } | undefined)?.allowed === 'function') {
      throw new LegacyAllowedOverrideError()
    }
    this.preferences = options.preferences
    this.throttleStore = options.throttle ?? new MemoryThrottleStore()
    this.now = options.now ?? (() => Date.now())
  }

  /**
   * Routes deliveries through a dispatcher (typically a @basaltkit/queue job
   * whose handler calls notifier.deliver) instead of sending inline.
   */
  useQueue(dispatch: (delivery: Delivery) => Promise<void>): this {
    this.enqueue = dispatch
    return this
  }

  /**
   * Renders and sends (or enqueues) a notification on every resolved
   * channel. Channel failures are isolated — one failing channel never
   * blocks the others; the report tells what happened.
   */
  async notify<T>(
    recipient: Notifiable,
    definition: NotificationDefinition<T>,
    ...rest: T extends void ? [] : [T]
  ): Promise<DeliveryReport> {
    const data = validateNotificationData(definition, rest[0])
    const requested =
      typeof definition.channels === 'function'
        ? definition.channels(recipient, data)
        : definition.channels

    const report: DeliveryReport = { sent: [], failed: [], skipped: [] }
    const tenantId = contextTenantId()
    for (const channelName of requested) {
      if (!(await this.wanted(recipient, definition, channelName))) {
        report.skipped.push(channelName)
        continue
      }
      if (definition.throttle) {
        const scope = definition.throttle.key ? definition.throttle.key(data, recipient) : ''
        const key = JSON.stringify([tenantId ?? null, definition.name, channelName, recipient.id, scope])
        if (!(await this.throttleStore.hit(key, definition.throttle.windowMs, this.now()))) {
          ;(report.throttled ??= []).push(channelName)
          continue
        }
      }
      if (!this.channels.has(channelName)) {
        throw new UnknownChannelError(channelName, definition.name)
      }
      const render = definition.via[channelName]
      if (!render) throw new MissingRendererError(channelName, definition.name)

      const delivery: Delivery = {
        notification: definition.name,
        channel: channelName,
        recipient,
        message: render(data, recipient),
        ...(tenantId !== undefined ? { tenantId } : {}),
      }
      try {
        if (this.enqueue) {
          await this.enqueue(delivery)
          report.sent.push({ channel: channelName })
        } else {
          const receipt = await this.deliver(delivery)
          report.sent.push(receipt?.providerId !== undefined ? { channel: channelName, providerId: receipt.providerId } : { channel: channelName })
        }
      } catch (error) {
        report.failed.push({ channel: channelName, error })
        await this.hooks?.emit('notification:failed', {
          notification: definition.name,
          channel: channelName,
          recipientId: recipient.id,
          ...(tenantId !== undefined ? { tenantId } : {}),
          error,
        })
      }
    }
    return report
  }

  /**
   * Whether the recipient gets `channel` for this notification. A mandatory
   * channel always does. Otherwise an inline `channelPreferences: false` mutes
   * it, then the most specific stored preference decides, then an inline
   * `true`, and only when the recipient stated nothing does the definition's
   * `defaults[channel]` (default `true`) apply.
   */
  private async wanted<T>(recipient: Notifiable, definition: NotificationDefinition<T>, channel: string): Promise<boolean> {
    if (definition.mandatory?.includes(channel)) return true
    const inline = recipient.channelPreferences?.[channel]
    if (inline === false) return false
    const stored = await this.preferences?.preference(recipient.id, definition.name, channel)
    if (stored !== undefined) return stored
    if (inline === true) return true
    return definition.defaults?.[channel] ?? true
  }

  async notifyMany<T>(
    recipients: Notifiable[],
    definition: NotificationDefinition<T>,
    ...rest: T extends void ? [] : [T]
  ): Promise<DeliveryReport[]> {
    const reports: DeliveryReport[] = []
    for (const recipient of recipients) {
      reports.push(await this.notify(recipient, definition, ...rest))
    }
    return reports
  }

  /**
   * Sends a rendered delivery through its channel driver — what a queue
   * worker calls. Throws on failure so the queue can retry.
   */
  async deliver(delivery: Delivery): Promise<void | ChannelReceipt> {
    const channel = this.channels.get(delivery.channel)
    if (!channel) throw new UnknownChannelError(delivery.channel, delivery.notification)
    const receipt = await channel.send(delivery.recipient, delivery.message, {
      notification: delivery.notification,
    })
    const providerId = receipt && typeof receipt.providerId === 'string' ? receipt.providerId : undefined
    const tenantId = delivery.tenantId ?? contextTenantId()
    await this.hooks?.emit('notification:sent', {
      notification: delivery.notification,
      channel: delivery.channel,
      recipientId: delivery.recipient.id,
      ...(tenantId !== undefined ? { tenantId } : {}),
      ...(providerId !== undefined ? { providerId } : {}),
    })
    return providerId === undefined ? undefined : { providerId }
  }
}
