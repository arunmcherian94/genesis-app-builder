import { describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  cb: null as null | ((u: unknown) => void),
  errCb: null as null | ((e: unknown) => void),
}))

vi.mock('@/lib/firebase', () => ({ auth: { name: 'mock-auth' } }))
vi.mock('firebase/auth', () => ({
  onAuthStateChanged: (
    _auth: unknown,
    cb: (u: unknown) => void,
    errCb: (e: unknown) => void,
  ) => {
    state.cb = cb
    state.errCb = errCb
  },
  signInWithEmailAndPassword: vi.fn<() => void>(),
  createUserWithEmailAndPassword: vi.fn<() => void>(),
  signOut: vi.fn<() => void>(),
}))

import { authReady, friendlyAuthError, useAuth } from './useAuth'

describe('friendlyAuthError', () => {
  const cases: Array<[string, string]> = [
    ['auth/invalid-credential', 'Email or password is incorrect'],
    ['auth/wrong-password', 'Email or password is incorrect'],
    ['auth/user-not-found', 'Email or password is incorrect'],
    ['auth/email-already-in-use', 'Email already in use'],
    ['auth/weak-password', 'Password too weak'],
    ['auth/too-many-requests', 'Too many attempts, try again later'],
    ['auth/invalid-email', 'Enter a valid email'],
  ]
  it.each(cases)('%s -> %s', (code, message) => {
    expect(friendlyAuthError({ code })).toBe(message)
  })

  it('maps network failures to a network message', () => {
    expect(friendlyAuthError({ code: 'auth/network-request-failed' })).toMatch(/network/i)
  })

  it('never leaks raw Firebase text for unknown errors', () => {
    const msg = friendlyAuthError({ code: 'auth/boom', message: 'Firebase: Error (auth/boom).' })
    expect(msg).toBe('Something went wrong, please try again')
    expect(friendlyAuthError(new Error('raw'))).toBe(msg)
    expect(friendlyAuthError(null)).toBe(msg)
  })
})

describe('useAuth', () => {
  it('authReady resolves on the first auth-state callback, not before', async () => {
    let resolved = false
    void authReady.then(() => (resolved = true))
    await Promise.resolve()
    expect(resolved).toBe(false)
    state.cb?.(null)
    await authReady
    expect(resolved).toBe(true)
  })

  it('exposes the user from the listener', () => {
    const { user } = useAuth()
    state.cb?.({ email: 'a@b.co' })
    expect(user.value).toEqual({ email: 'a@b.co' })
    state.cb?.(null)
    expect(user.value).toBeNull()
  })

  it('the listener error callback also resolves authReady, leaving the user null', async () => {
    const { user } = useAuth()
    state.cb?.({ email: 'a@b.co' })
    state.errCb?.(new Error('boom'))
    await authReady
    expect(user.value).toBeNull()
  })

  it('user.value is the raw object, not a deep readonly proxy', () => {
    const raw = { email: 'a@b.co', getIdToken: () => 'x' }
    const { user } = useAuth()
    state.cb?.(raw)
    expect(user.value).toBe(raw)
  })
})
