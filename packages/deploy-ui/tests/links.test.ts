// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { external, safeUrl, shown, validLinks } from '../src/client/links.js'

describe('app links from the server', () => {
  it('only https to a plain host (and a path) becomes a link', () => {
    expect(safeUrl('https://mukanda.aipro.ao/')).toBe('https://mukanda.aipro.ao/')
    expect(safeUrl('https://mukanda.aipro.ao/api/readyz')).toBe('https://mukanda.aipro.ao/api/readyz')
    for (const bad of ['javascript:alert(1)', 'http://mukanda.aipro.ao/', 'https://user:pw@mukanda.aipro.ao/', 'https://mukanda.aipro.ao/"onmouseover=x', 'data:text/html,x', 'https://localhost/', 7, undefined]) {
      expect(safeUrl(bad), String(bad)).toBeUndefined()
    }
  })

  it('links without a safe app or health are no links; an unsafe api is dropped', () => {
    expect(validLinks({ app: 'https://acme.example.com/', health: 'https://acme.example.com/api/health', api: 'javascript:x', tenants: 'https://*.acme.example.com/' }))
      .toEqual({ app: 'https://acme.example.com/', health: 'https://acme.example.com/api/health', tenants: 'https://*.acme.example.com/' })
    expect(validLinks({ app: 'javascript:x', health: 'https://acme.example.com/health' })).toBeUndefined()
    expect(validLinks(null)).toBeUndefined()
  })

  it('opens in a new tab that learns nothing about this page', () => {
    const a = external('https://acme.example.com/')
    expect(a.getAttribute('href')).toBe('https://acme.example.com/')
    expect(a.target).toBe('_blank')
    expect(a.rel).toBe('noopener noreferrer')
    expect(a.textContent).toContain('acme.example.com')
    expect(shown('https://acme.example.com/api/')).toBe('acme.example.com/api')
  })
})
