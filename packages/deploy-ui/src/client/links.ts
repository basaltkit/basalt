import type { AppLinks } from '@basaltkit/deploy/protocol'
import { el } from './dom.js'
import { icon } from './icons.js'

/**
 * The app's addresses come from the server's answer: only `https://` to a
 * plain host name (and a path) becomes a link — never `javascript:`, never a
 * credential in the URL. Anything else is not shown.
 */
const SAFE = /^https:\/\/[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d{1,5})?(\/[A-Za-z0-9._~\-/]*)?$/

export function safeUrl(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 300 && SAFE.test(value) ? value : undefined
}

/** The links of a status, the unsafe ones dropped; undefined without an app link. */
export function validLinks(value: unknown): AppLinks | undefined {
  if (!value || typeof value !== 'object') return undefined
  const v = value as Record<string, unknown>
  const app = safeUrl(v['app'])
  const health = safeUrl(v['health'])
  if (!app || !health) return undefined
  const api = safeUrl(v['api'])
  const tenants = typeof v['tenants'] === 'string' && /^https:\/\/\*\.[a-z0-9.-]+\/$/.test(v['tenants']) ? v['tenants'] : undefined
  return { app, health, ...(api ? { api } : {}), ...(tenants ? { tenants } : {}) }
}

/** `mukanda.aipro.ao/api/readyz` — what a person reads, without the scheme. */
export const shown = (url: string) => url.replace(/^https:\/\//, '').replace(/\/$/, '')

/** A link that opens in a new tab and tells that tab nothing about this page. */
export function external(url: string, label: string = shown(url), className = 'ext-link'): HTMLAnchorElement {
  const a = el('a', { class: className }, label, ' ', icon('external')) as HTMLAnchorElement
  a.href = url
  a.target = '_blank'
  a.rel = 'noopener noreferrer'
  return a
}
