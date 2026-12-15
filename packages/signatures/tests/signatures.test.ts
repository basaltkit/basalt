import { describe, expect, it } from 'vitest'
import { HookBus, runWithContext } from '@basaltkit/core'
import { linkDriver, MemorySignatureStore, Signatures, type SignatureDocument, type SignatureDriver } from '../src/index.js'

const pdf: SignatureDocument = { bytes: Buffer.from('%PDF-1.7 procuração'), name: 'procuração.pdf', contentType: 'application/pdf' }

function setup(extra: { drivers?: SignatureDriver[]; document?: () => SignatureDocument } = {}) {
  const hooks = new HookBus()
  const events: string[] = []
  for (const name of ['signature:requested', 'signature:signed', 'signature:completed', 'signature:declined', 'signature:expired', 'signature:cancelled'] as const) {
    hooks.on(name, () => {
      events.push(name)
    })
  }
  let now = 1_000_000
  const tokens: Record<string, string> = {}
  const signatures = new Signatures({
    drivers: extra.drivers ?? [linkDriver({ url: (token, { signer }) => ((tokens[signer.email] = token), `https://acme.lex.ao/assinar/${token}`) })],
    store: new MemorySignatureStore(),
    loadDocument: async () => extra.document?.() ?? pdf,
    hooks,
    now: () => now,
  })
  return { signatures, events, tokens, advance: (ms: number) => (now += ms) }
}

const acme = <T>(fn: () => Promise<T>) => runWithContext({ tenant: { id: 'acme' }, user: { id: 'u1' } } as never, fn)

describe('Signatures with the link driver', () => {
  it('signs in order, records evidence, and completes', async () => {
    const { signatures, events, tokens } = setup()
    const { request, links } = await acme(() =>
      signatures.request({
        title: 'Procuração forense',
        document: pdf,
        reference: { type: 'document', id: 'doc_42' },
        signers: [
          { name: 'Cliente', email: 'Cliente@Acme.ao', order: 1 },
          { name: 'Advogada', email: 'ana@firm.ao', order: 2 },
        ],
      }),
    )
    expect(request).toMatchObject({ status: 'sent', tenantId: 'acme', requestedBy: 'u1', driver: 'link' })
    expect(request.document.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(Object.values(links)).toHaveLength(2)
    expect(JSON.stringify(request)).not.toContain(tokens['ana@firm.ao']) // only hashes are stored

    // The second signer cannot go first.
    await expect(acme(() => signatures.signWithToken(tokens['ana@firm.ao']!, { typedName: 'Ana', consent: 'ok' }))).rejects.toMatchObject({ code: 'SIGNATURE_NOT_YOUR_TURN' })

    await acme(() => signatures.signWithToken(tokens['cliente@acme.ao']!, { typedName: 'Cliente Lda', consent: 'Li e assino.', ip: '203.0.113.9', userAgent: 'Mozilla' }))
    const done = await acme(() => signatures.signWithToken(tokens['ana@firm.ao']!, { typedName: 'Ana Lopes', consent: 'Li e assino.' }))
    expect(done.status).toBe('signed')
    expect(done.signers[0]!.evidence).toMatchObject({ method: 'link', typedName: 'Cliente Lda', ip: '203.0.113.9', documentSha256: request.document.sha256 })
    expect(events).toEqual(['signature:requested', 'signature:signed', 'signature:signed', 'signature:completed'])

    // A used token cannot sign again, and the signed document is the original.
    await expect(acme(() => signatures.signWithToken(tokens['ana@firm.ao']!, { typedName: 'x', consent: 'x' }))).rejects.toMatchObject({ status: 409 })
    expect(Buffer.from(await acme(() => signatures.signedDocument(request.id))).toString()).toBe('%PDF-1.7 procuração')
  })

  it('a decline closes the request; parallel signers both count', async () => {
    const { signatures, tokens } = setup()
    await acme(() => signatures.request({ title: 'Contrato', document: pdf, signers: [{ name: 'A', email: 'a@x.ao' }, { name: 'B', email: 'b@x.ao' }] }))
    await Promise.all([
      acme(() => signatures.signWithToken(tokens['a@x.ao']!, { typedName: 'A', consent: 'ok' })),
      acme(() => signatures.declineWithToken(tokens['b@x.ao']!, { reason: 'Cláusula 7.ª' })),
    ])
    const [request] = await acme(() => signatures.list())
    expect(request!.status).toBe('declined')
    expect(request!.signers.map((s) => s.status)).toEqual(['signed', 'declined'])
    expect(request!.signers[1]!.declineReason).toBe('Cláusula 7.ª')
  })

  it('never shows a changed document; expires and cancels', async () => {
    let bytes = pdf.bytes
    const { signatures, tokens, events, advance } = setup({ document: () => ({ ...pdf, bytes }) })
    const { request } = await acme(() => signatures.request({ title: 'T', document: pdf, signers: [{ name: 'A', email: 'a@x.ao' }], expiresIn: '7d' }))
    bytes = Buffer.from('%PDF-1.7 altered')
    await expect(acme(() => signatures.document(request))).rejects.toMatchObject({ code: 'SIGNATURE_DOCUMENT_CHANGED' })

    advance(8 * 86_400_000)
    await expect(acme(() => signatures.signWithToken(tokens['a@x.ao']!, { typedName: 'A', consent: 'ok' }))).rejects.toMatchObject({ code: 'SIGNATURE_NOT_OPEN' })
    expect(await signatures.expireDue()).toBe(1)
    expect((await acme(() => signatures.get(request.id)))!.status).toBe('expired')

    const second = await acme(() => signatures.request({ title: 'T2', document: pdf, signers: [{ name: 'A', email: 'a@x.ao' }] }))
    expect((await acme(() => signatures.cancel(second.request.id, 'Enviado por engano'))).status).toBe('cancelled')
    expect(events.filter((e) => e === 'signature:expired' || e === 'signature:cancelled')).toEqual(['signature:expired', 'signature:cancelled'])
  })

  it('keeps tenants apart and refuses bad input', async () => {
    const { signatures, tokens } = setup()
    const { request } = await acme(() => signatures.request({ title: 'T', document: pdf, signers: [{ name: 'A', email: 'a@x.ao' }] }))
    const globex = <T>(fn: () => Promise<T>) => runWithContext({ tenant: { id: 'globex' } } as never, fn)
    expect(await globex(() => signatures.get(request.id))).toBeNull()
    await expect(globex(() => signatures.byToken(tokens['a@x.ao']!))).rejects.toMatchObject({ status: 404 })
    await expect(acme(() => signatures.byToken('x'.repeat(43)))).rejects.toMatchObject({ status: 404 })
    await expect(signatures.request({ title: 'T', document: pdf, signers: [{ name: 'A', email: 'a@x.ao' }, { name: 'B', email: 'A@x.ao' }] })).rejects.toThrow(/twice/)
    await expect(signatures.request({ title: 'T', document: pdf, signers: [{ name: 'A', email: 'nope' }] })).rejects.toThrow(/not an email/)
  })
})

describe('Signatures with a provider driver', () => {
  it('applies webhook events by envelope and signer, ignoring replays', async () => {
    const provider: SignatureDriver = {
      name: 'acmesign',
      async send(request) {
        return { providerRef: `env_${request.id}`, signers: Object.fromEntries(request.signers.map((s, i) => [s.id, { providerRef: `sig_${i}` }])) }
      },
      async signedDocument() {
        return Buffer.from('%PDF stamped')
      },
    }
    const { signatures, events } = setup({ drivers: [provider] })
    const { request } = await acme(() => signatures.request({ title: 'T', document: pdf, signers: [{ name: 'A', email: 'a@x.ao' }, { name: 'B', email: 'b@x.ao' }] }))
    expect(await signatures.applyProviderEvent('acmesign', { type: 'signed', providerRef: request.providerRef!, signer: { providerRef: 'sig_0' }, evidence: { auditId: 'x1' } })).toBe(true)
    expect(await signatures.applyProviderEvent('acmesign', { type: 'signed', providerRef: request.providerRef!, signer: { email: 'B@x.ao' } })).toBe(true)
    expect(await signatures.applyProviderEvent('acmesign', { type: 'signed', providerRef: request.providerRef!, signer: { email: 'b@x.ao' } })).toBe(false)
    expect(await signatures.applyProviderEvent('acmesign', { type: 'signed', providerRef: 'unknown', signer: { email: 'b@x.ao' } })).toBe(false)
    const signed = await acme(() => signatures.get(request.id))
    expect(signed!.status).toBe('signed')
    expect(signed!.signers[0]!.evidence!.provider).toEqual({ auditId: 'x1' })
    expect(Buffer.from(await acme(() => signatures.signedDocument(request.id))).toString()).toBe('%PDF stamped')
    expect(events).toContain('signature:completed')
  })
})
