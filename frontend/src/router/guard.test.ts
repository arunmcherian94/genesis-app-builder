import { describe, expect, it } from 'vitest'
import type { RouteLocationNormalized } from 'vue-router'
import { createAuthGuard, safeRedirect } from './guard'

function route(
  fullPath: string,
  meta: RouteLocationNormalized['meta'],
  query: Record<string, string> = {},
): RouteLocationNormalized {
  return { fullPath, meta, query } as unknown as RouteLocationNormalized
}

const protectedRoute = route('/dashboard', { requiresAuth: true })

describe('auth guard', () => {
  it('waits for auth before deciding', async () => {
    let release!: () => void
    const authReady = new Promise<void>((r) => (release = r))
    let signedIn = false
    const guard = createAuthGuard({ authReady, isSignedIn: () => signedIn })

    let decided = false
    const result = guard(protectedRoute).then((r) => {
      decided = true
      return r
    })
    await Promise.resolve()
    expect(decided).toBe(false) // no decision (and no flash to /login) while restoring

    signedIn = true // the session restored
    release()
    expect(await result).toBe(true)
  })

  it('redirects signed out visitors to /login with a redirect param', async () => {
    const guard = createAuthGuard({ authReady: Promise.resolve(), isSignedIn: () => false })
    expect(await guard(route('/dashboard?x=1', { requiresAuth: true }))).toEqual({
      path: '/login',
      query: { redirect: '/dashboard?x=1' },
    })
  })

  it('returns to the original page after sign-in', async () => {
    const guard = createAuthGuard({ authReady: Promise.resolve(), isSignedIn: () => true })
    const login = route('/login', { guestOnly: true }, { redirect: '/dashboard?x=1' })
    expect(await guard(login)).toBe('/dashboard?x=1')
  })

  it('sends signed-in users on /login to the dashboard when there is no redirect', async () => {
    const guard = createAuthGuard({ authReady: Promise.resolve(), isSignedIn: () => true })
    expect(await guard(route('/login', { guestOnly: true }))).toBe('/dashboard')
  })

  it('lets signed-in users through protected routes and guests through /login', async () => {
    const inGuard = createAuthGuard({ authReady: Promise.resolve(), isSignedIn: () => true })
    expect(await inGuard(protectedRoute)).toBe(true)
    const outGuard = createAuthGuard({ authReady: Promise.resolve(), isSignedIn: () => false })
    expect(await outGuard(route('/login', { guestOnly: true }))).toBe(true)
  })

  it('workspace needs sign-in', async () => {
    const guard = createAuthGuard({ authReady: Promise.resolve(), isSignedIn: () => false })
    expect(await guard(route('/projects/p1', { requiresAuth: true }))).toEqual({
      path: '/login',
      query: { redirect: '/projects/p1' },
    })
  })

  it('rejects open-redirect targets', async () => {
    const guard = createAuthGuard({ authReady: Promise.resolve(), isSignedIn: () => true })
    for (const bad of ['https://evil.test', '//evil.test', '/\\evil.test', 'javascript:alert(1)']) {
      expect(await guard(route('/login', { guestOnly: true }, { redirect: bad }))).toBe(
        '/dashboard',
      )
    }
  })
})

describe('safeRedirect', () => {
  it('accepts internal paths only', () => {
    expect(safeRedirect('/dashboard')).toBe('/dashboard')
    expect(safeRedirect('/a/b?c=d#e')).toBe('/a/b?c=d#e')
    expect(safeRedirect('dashboard')).toBeNull()
    expect(safeRedirect('//evil.test')).toBeNull()
    expect(safeRedirect('/\\evil.test')).toBeNull()
    expect(safeRedirect(undefined)).toBeNull()
    expect(safeRedirect(['/a'])).toBeNull()
  })
})
