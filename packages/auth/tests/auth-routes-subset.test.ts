import { describe, expect, it } from 'vitest'
import { authRoutes, mfaRoutes } from '../src/index.js'

// BK-007 (SmartLand): pick route groups and serve them under another path.
const urls = (routes: { method: string | string[]; url: string }[]) => routes.map((r) => `${r.method} ${r.url}`)

describe('authRoutes({ only, basePath }) (BK-007)', () => {
  it('serves every route under /auth by default', () => {
    const all = urls(authRoutes())
    expect(all).toContain('POST /auth/login')
    expect(all).toContain('POST /auth/password/reset')
    expect(all).toHaveLength(11)
  })

  it('only keeps the chosen groups', () => {
    expect(urls(authRoutes({ only: ['verify', 'password'] })).sort()).toEqual([
      'POST /auth/password/forgot',
      'POST /auth/password/reset',
      'POST /auth/verify',
      'POST /auth/verify/request',
    ])
    expect(urls(authRoutes({ only: ['session'] })).sort()).toEqual(['GET /auth/me', 'POST /auth/logout', 'POST /auth/refresh'])
    expect(authRoutes({ only: [] })).toEqual([])
  })

  it('refuses an unknown group', () => {
    expect(() => authRoutes({ only: ['passwords' as never] })).toThrow(TypeError)
  })

  it('basePath moves the routes, a trailing slash is ignored', () => {
    expect(urls(authRoutes({ only: ['login'], basePath: '/api/auth/' })).sort()).toEqual([
      'POST /api/auth/login',
      'POST /api/auth/login/mfa',
      'POST /api/auth/login/redeem',
    ])
    expect(urls(mfaRoutes({ basePath: '/api/auth' })).every((u) => u.includes(' /api/auth/mfa/'))).toBe(true)
  })

  it('refuses a basePath that is not an absolute path', () => {
    for (const bad of ['api/auth', '/', '//x', '/a b', '/a?x']) expect(() => authRoutes({ basePath: bad })).toThrow(TypeError)
  })

  it('meta still applies, as defaults', () => {
    const [login] = authRoutes({ only: ['login'], meta: { tenant: false, account: 'x' } })
    expect(login?.meta).toMatchObject({ tenant: false, account: true })
  })
})
