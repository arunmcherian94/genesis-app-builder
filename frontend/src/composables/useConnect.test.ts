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
import { parseCallbackResult, readCallbackResult, useConnect } from './useConnect'

beforeEach(() => {
  apiFetch.mockReset()
})

describe('useConnect', () => {
  it('calls /v1/oauth/start and navigates to the authorize URL', async () => {
    apiFetch.mockResolvedValue({ authorizeUrl: 'https://hl.example/choose' })
    const navigate = vi.fn<(url: string) => void>()
    const { connect, pending, error } = useConnect(navigate)
    await connect()
    expect(apiFetch).toHaveBeenCalledWith('/v1/oauth/start', { method: 'POST' })
    expect(navigate).toHaveBeenCalledWith('https://hl.example/choose')
    expect(error.value).toBeNull()
    expect(pending.value).toBe(true) // page is unloading
  })

  it('maps an ApiError to a message with the request ID and re-enables the button', async () => {
    apiFetch.mockRejectedValue(
      new ApiError({ status: 500, title: 'Server error', requestId: 'req-1' }),
    )
    const navigate = vi.fn<(url: string) => void>()
    const { connect, pending, error } = useConnect(navigate)
    await connect()
    expect(navigate).not.toHaveBeenCalled()
    expect(error.value).toBe('Server error (request ID: req-1)')
    expect(pending.value).toBe(false)
  })

  it('ignores a second click while pending', async () => {
    apiFetch.mockReturnValue(new Promise(() => {}))
    const { connect } = useConnect(vi.fn<(url: string) => void>())
    void connect()
    void connect()
    expect(apiFetch).toHaveBeenCalledTimes(1)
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
    const r = readCallbackResult(route, { replace })
    expect(r).toEqual({ type: 'connected', locationId: 'loc1' })
    expect(replace).toHaveBeenCalledWith({ query: { keep: 'me' } })
  })

  it('does not touch the router when there is no result', () => {
    const replace = vi.fn<(to: unknown) => Promise<void>>()
    const route = { query: { keep: 'me' } } as unknown as RouteLocationNormalizedLoaded
    expect(readCallbackResult(route, { replace })).toBeNull()
    expect(replace).not.toHaveBeenCalled()
  })
})
