import { effectScope } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RouteLocationNormalizedLoaded } from 'vue-router'

const apiFetch = vi.fn<(...a: unknown[]) => Promise<unknown>>()
vi.mock('@/lib/api', async () => {
  class ApiError extends Error {
    status: number
    title: string
    detail?: string
    requestId?: string
    constructor(init: { status: number; title: string; detail?: string; requestId?: string }) {
      super(init.detail ?? init.title)
      this.status = init.status
      this.title = init.title
      this.detail = init.detail
      this.requestId = init.requestId
    }
  }
  return { apiFetch: (...a: unknown[]) => apiFetch(...a), ApiError }
})

import { ApiError } from '@/lib/api'
vi.mock('@/config', () => ({
  oauthAuthorizeHosts: ['hl.example'],
  oauthBindingMaxAgeSeconds: 600,
}))

import { connectedMessage, parseCallbackResult, readCallbackResult, useConnect } from './useConnect'

beforeEach(() => {
  apiFetch.mockReset()
})

describe('useConnect', () => {
  const start = { authorizeUrl: 'https://hl.example/choose', browserBinding: 'bind-1' }

  it('calls /v1/oauth/start, sets the binding cookie, then navigates', async () => {
    apiFetch.mockResolvedValue(start)
    const calls: string[] = []
    const navigate = vi.fn<(url: string) => void>(() => calls.push('navigate'))
    const setCookie = vi.fn<(c: string) => void>(() => calls.push('cookie'))
    const { connect, pending, error } = useConnect(navigate, setCookie)
    await connect()
    expect(apiFetch).toHaveBeenCalledWith('/v1/oauth/start', { method: 'POST' })
    expect(setCookie).toHaveBeenCalledWith(
      '__session=bind-1; Path=/v1/oauth/callback; Max-Age=600; SameSite=Lax; Secure',
    )
    expect(navigate).toHaveBeenCalledWith('https://hl.example/choose')
    expect(calls).toEqual(['cookie', 'navigate'])
    expect(error.value).toBeNull()
    expect(pending.value).toBe(true) // page is unloading
  })

  it.each([
    'javascript:alert(1)',
    'https://evil.example/choose',
    'http://hl.example/choose',
    'nope',
  ])('rejects authorize URL %s: no cookie, no navigation', async (authorizeUrl) => {
    apiFetch.mockResolvedValue({ authorizeUrl, browserBinding: 'b' })
    const navigate = vi.fn<(url: string) => void>()
    const setCookie = vi.fn<(c: string) => void>()
    const { connect, pending, error } = useConnect(navigate, setCookie)
    await connect()
    expect(navigate).not.toHaveBeenCalled()
    expect(setCookie).not.toHaveBeenCalled()
    expect(error.value).toMatch(/Could not start/)
    expect(pending.value).toBe(false)
  })

  it('maps an ApiError to a message with the request ID and re-enables the button', async () => {
    apiFetch.mockRejectedValue(
      new ApiError({ status: 500, title: 'Server error', requestId: 'req-1' }),
    )
    const navigate = vi.fn<(url: string) => void>()
    const { connect, pending, error } = useConnect(navigate, vi.fn<(c: string) => void>())
    await connect()
    expect(navigate).not.toHaveBeenCalled()
    expect(error.value).toBe('Server error (request ID: req-1)')
    expect(pending.value).toBe(false)
  })

  it('ignores a second click while pending', async () => {
    apiFetch.mockReturnValue(new Promise(() => {}))
    const { connect } = useConnect(vi.fn<(url: string) => void>(), vi.fn<(c: string) => void>())
    void connect()
    void connect()
    expect(apiFetch).toHaveBeenCalledTimes(1)
  })

  it('resets pending on a persisted pageshow only, and stops listening on dispose', async () => {
    apiFetch.mockResolvedValue(start)
    const scope = effectScope()
    const { connect, pending } = scope.run(() =>
      useConnect(vi.fn<(url: string) => void>(), vi.fn<(c: string) => void>()),
    )!
    await connect()
    expect(pending.value).toBe(true)
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }))
    expect(pending.value).toBe(true)
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    expect(pending.value).toBe(false)
    await connect()
    scope.stop()
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    expect(pending.value).toBe(true)
  })
})

describe('connectedMessage', () => {
  const locs = [
    { locationId: 'a', locationName: 'Alpha' },
    { locationId: 'b', locationName: null },
  ]
  const ok = (id: string) => ({ type: 'connected', locationId: id }) as const
  it('is generic while loading, named when present, null for an unknown id', () => {
    expect(connectedMessage(ok('a'), [], true)).toBe('Connected.')
    expect(connectedMessage(ok('a'), locs, false)).toBe('Connected: Alpha')
    expect(connectedMessage(ok('b'), locs, false)).toBe('Connected: b')
    expect(connectedMessage(ok('crafted'), locs, false)).toBeNull()
    expect(connectedMessage({ type: 'error', message: 'x' }, locs, false)).toBeNull()
    expect(connectedMessage(null, locs, false)).toBeNull()
  })
})

describe('callback result', () => {
  it('parses the success and each error kind', () => {
    expect(parseCallbackResult({ connected: 'loc1' })).toEqual({
      type: 'connected',
      locationId: 'loc1',
    })
    const expected: Record<string, RegExp> = {
      invalid_state: /expired or was already used/,
      denied: /cancelled/,
      company_token: /not the agency/,
      limit_reached: /reached the limit/,
      exchange_failed: /didn't complete/,
      browser_mismatch: /different browser/,
    }
    for (const [kind, re] of Object.entries(expected)) {
      const r = parseCallbackResult({ connectError: kind })
      expect(r).toMatchObject({ type: 'error' })
      expect((r as { message: string }).message).toMatch(re)
    }
  })

  it('uses a generic message for an unknown kind and null when absent', () => {
    expect(parseCallbackResult({ connectError: 'nope' })).toEqual({
      type: 'error',
      message: 'The connection did not complete. Try again.',
    })
    expect(parseCallbackResult({ other: 'x' })).toBeNull()
  })

  it('clears only its own params', () => {
    const replace = vi.fn<(to: unknown) => Promise<void>>()
    const route = {
      query: { connected: 'loc1', keep: 'me' },
    } as unknown as RouteLocationNormalizedLoaded
    const setCookie = vi.fn<(c: string) => void>()
    const r = readCallbackResult(route, { replace }, setCookie)
    expect(r).toEqual({ type: 'connected', locationId: 'loc1' })
    expect(setCookie).toHaveBeenCalledWith(
      '__session=; Path=/v1/oauth/callback; Max-Age=0; SameSite=Lax; Secure',
    )
    expect(replace).toHaveBeenCalledWith({ query: { keep: 'me' } })
  })

  it('keeps the binding cookie on browser_mismatch', () => {
    const replace = vi.fn<(to: unknown) => Promise<void>>()
    const route = {
      query: { connectError: 'browser_mismatch' },
    } as unknown as RouteLocationNormalizedLoaded
    const setCookie = vi.fn<(c: string) => void>()
    expect(readCallbackResult(route, { replace }, setCookie)?.type).toBe('error')
    expect(setCookie).not.toHaveBeenCalled()
  })

  it('does not touch the router when there is no result', () => {
    const replace = vi.fn<(to: unknown) => Promise<void>>()
    const route = { query: { keep: 'me' } } as unknown as RouteLocationNormalizedLoaded
    const setCookie = vi.fn<(c: string) => void>()
    expect(readCallbackResult(route, { replace }, setCookie)).toBeNull()
    expect(replace).not.toHaveBeenCalled()
    expect(setCookie).not.toHaveBeenCalled()
  })
})
