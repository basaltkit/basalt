import { describe, expect, it } from 'vitest'
import { createApp, runWithContext } from '@basaltkit/core'
import {
  defineNotification,
  MemoryInAppStore,
  NOTIFIER,
  inAppRoutes,
  notificationsPlugin,
  SmsChannel,
  SmsMessageEmptyError,
  whatsappChannel,
  type SmsSendInput,
  type ThrottleStore,
} from '../src/index.js'

/** LexFirma round 3 · provider ids, WhatsApp templates and status callbacks, shared throttle, ISO dates. */
describe('SMS/WhatsApp delivery details', () => {
  it('returns the provider id, passes template and statusCallback, and refuses an empty message', async () => {
    const sent: SmsSendInput[] = []
    const channel = whatsappChannel(
      { send: async (m) => (sent.push(m), { id: `SM${sent.length}` }) },
      { statusCallback: ({ notification }) => `https://app.test/hooks/twilio?n=${notification}` },
    )
    const receipt = await channel.send(
      { id: 'u1', phone: '+244900' },
      { template: { name: 'prazo_lembrete', language: 'pt_PT', variables: ['2026/0001'] } },
      { notification: 'deadline' },
    )
    expect(receipt).toEqual({ providerId: 'SM1' })
    expect(sent[0]).toEqual({
      to: '+244900',
      body: '',
      template: { name: 'prazo_lembrete', language: 'pt_PT', variables: ['2026/0001'] },
      statusCallback: 'https://app.test/hooks/twilio?n=deadline',
    })
    await expect(channel.send({ id: 'u1', phone: '+1' }, {}, { notification: 'x' })).rejects.toBeInstanceOf(SmsMessageEmptyError)
    // A sender that returns nothing still works.
    expect(await new SmsChannel({ send: async () => {} }).send({ id: 'u', phone: '+1' }, { body: 'x' }, { notification: 'x' })).toBeUndefined()
  })

  it('the notifier reports the provider id, on the report and the hook', async () => {
    const hits: string[] = []
    const throttle: ThrottleStore = {
      async hit(key) {
        hits.push(key)
        return true
      },
    }
    const app = await createApp({
      plugins: [notificationsPlugin({ inApp: false, throttle, channels: [new SmsChannel({ send: async () => ({ id: 'SM42' }) })] })],
    }).boot()
    const seen: unknown[] = []
    app.hooks.on('notification:sent', (p) => {
      seen.push(p.providerId)
    })
    const def = defineNotification({ name: 'ping', channels: ['sms'], throttle: { windowMs: 1000 }, via: { sms: () => ({ body: 'hi' }) } })
    const report = await app.container.get(NOTIFIER).notify({ id: 'u1', phone: '+1' }, def)
    expect(report.sent).toEqual([{ channel: 'sms', providerId: 'SM42' }])
    expect(seen).toEqual(['SM42'])
    expect(hits).toHaveLength(1) // the plugin's throttle store, not a private one
    await app.shutdown()
  })
})

describe('inAppRoutes({ dates: "iso" })', () => {
  it('writes at and readAt as ISO strings', async () => {
    const store = new MemoryInAppStore()
    const app = await createApp({ plugins: [notificationsPlugin({ inApp: store })] }).boot()
    await store.append({ id: 'n1', recipientId: 'u1', notification: 't', title: 'x', at: Date.UTC(2026, 11, 15, 9) })
    const list = (iso: boolean) => {
      const r = inAppRoutes(iso ? { dates: 'iso' } : {}).find((x) => x.url === '/me/notifications')!
      return runWithContext({ user: { id: 'u1' }, container: app.container } as never, () =>
        (r.handler as (a: unknown) => Promise<Array<{ at: unknown }>>)({ query: {}, params: {} }),
      )
    }
    expect((await list(true))[0]!.at).toBe('2026-12-15T09:00:00.000Z')
    expect((await list(false))[0]!.at).toBe(Date.UTC(2026, 11, 15, 9))
    await app.shutdown()
  })
})
