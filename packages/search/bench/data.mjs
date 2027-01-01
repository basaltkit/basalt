// Deterministic, SaaS-shaped records: a title and a body (the indexed fields),
// a status (filterable) and an owner, spread over 20 tenants of Zipf-skewed
// size. The same seed always gives the same data, so both drivers see
// identical input.
export const TENANTS = 20

export function rng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const zipf = (r, n) => Math.min(n - 1, Math.floor(n ** r() - 1))
const SYL = ['ba', 'co', 'da', 'fa', 'ge', 'lu', 'ma', 'no', 'pa', 'que', 'ra', 'so', 'ta', 'vi', 'xe', 'zu', 'in', 'vo', 'ic', 'pro', 'con', 'tra', 'fac', 'tur']
const STATUS = ['open', 'closed', 'pending', 'archived']

export function vocabulary(size = 5000, seed = 43) {
  const r = rng(seed)
  const words = new Set()
  while (words.size < size) {
    let w = ''
    for (let i = 0, n = 1 + Math.floor(r() * 4); i < n; i++) w += SYL[Math.floor(r() * SYL.length)]
    if (r() < 0.05) w += String(Math.floor(r() * 1000))
    words.add(w + ['', '', '', 'ção', 'é'][Math.floor(r() * 5)])
  }
  return ['alpha', ...words]
}

export function corpus({ docs, seed = 42 }) {
  const r = rng(seed)
  const vocab = vocabulary()
  const words = (n) => {
    const out = []
    for (let k = 0; k < n; k++) {
      let w = vocab[zipf(r, vocab.length)]
      if (r() < 0.08) w = w[0].toUpperCase() + w.slice(1)
      out.push(w)
    }
    return out.join(' ')
  }
  const out = []
  for (let i = 0; i < docs; i++) {
    out.push({
      id: `rec-${i}`,
      tenantId: `tenant-${zipf(r, TENANTS)}`,
      title: words(3 + Math.floor(r() * 6)),
      body: words(20 + Math.floor(r() * 180)),
      status: STATUS[Math.floor(r() * STATUS.length)],
      ownerId: Math.floor(r() * 1000),
    })
  }
  return out
}

export function queries(count, seed = 7) {
  const r = rng(seed)
  const vocab = vocabulary()
  const out = []
  for (let i = 0; i < count; i++) {
    const terms = []
    for (let k = 0, n = 1 + Math.floor(r() * 3); k < n; k++) {
      const w = vocab[zipf(r, 400)]
      terms.push(r() < 0.4 ? w.slice(0, Math.max(2, Math.ceil(w.length / 2))) : w)
    }
    out.push({ tenantId: `tenant-${zipf(r, TENANTS)}`, q: terms.join(' '), limit: 20, status: STATUS[Math.floor(r() * STATUS.length)] })
  }
  return out
}
