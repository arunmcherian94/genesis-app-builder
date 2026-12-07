import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const authMock = vi.hoisted(() => ({
  auth: { currentUser: null as null | { getIdToken: () => Promise<string> } },
}))
vi.mock('@/lib/firebase', () => authMock)

import { apiTimeoutMs } from '@/config'
import { ApiError, apiFetch } from './api'

describe('apiFetch', () => {
  const fetchMock = vi.fn<typeof fetch>()

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock)
    authMock.auth.currentUser = null
  })
  afterEach(() => {
    fetchMock.mockReset()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('adds the bearer token when signed in', async () => {
    authMock.auth.currentUser = { getIdToken: async () => 'tok-123' }
    fetchMock.mockResolvedValue(new Response('{"uid":"u1"}'))
    const out = await apiFetch<{ uid: string }>('/v1/me')
    expect(out.uid).toBe('u1')
    const [url, init] = fetchMock.mock.calls[0]!
    expect(String(url)).toMatch(/\/v1\/me$/)
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer tok-123')
  })

  it('sends no Authorization header when signed out', async () => {
    fetchMock.mockResolvedValue(new Response('{}'))
    await apiFetch('/v1/health')
    expect(new Headers(fetchMock.mock.calls[0]![1]?.headers).has('Authorization')).toBe(false)
  })

  it('returns undefined for 204 No Content instead of parsing a body', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))
    await expect(apiFetch<void>('/v1/projects/p1', { method: 'DELETE' })).resolves.toBeUndefined()
  })

  it('turns problem+json into an ApiError with all fields', async () => {
    const problem = {
      type: 'https://example.test/problems/validation-failed',
      title: 'Validation failed',
      status: 422,
      detail: 'bad',
      requestId: 'req-1',
      errors: [{ path: '/name', message: 'required' }],
    }
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(problem), {
        status: 422,
        headers: { 'Content-Type': 'application/problem+json' },
      }),
    )
    const err = await apiFetch('/v1/x').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err).toMatchObject({
      status: 422,
      type: problem.type,
      title: 'Validation failed',
      detail: 'bad',
      requestId: 'req-1',
      errors: problem.errors,
    })
  })

  it('reads Retry-After (seconds) into retryAfterSeconds', async () => {
    const problem = { type: 't', title: 'Too many requests', status: 429, requestId: 'r' }
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(problem), {
        status: 429,
        headers: { 'Content-Type': 'application/problem+json', 'Retry-After': '42' },
      }),
    )
    const err = await apiFetch('/v1/x').catch((e: unknown) => e)
    expect(err).toMatchObject({ status: 429, title: 'Too many requests', retryAfterSeconds: 42 })
  })

  it('ignores a missing or non-seconds Retry-After', async () => {
    fetchMock.mockResolvedValueOnce(new Response('', { status: 503 }))
    fetchMock.mockResolvedValueOnce(
      new Response('', {
        status: 503,
        headers: { 'Retry-After': 'Wed, 21 Oct 2026 07:28:00 GMT' },
      }),
    )
    const a = (await apiFetch('/v1/x').catch((e: unknown) => e)) as ApiError
    const b = (await apiFetch('/v1/x').catch((e: unknown) => e)) as ApiError
    expect(a.retryAfterSeconds).toBeUndefined()
    expect(b.retryAfterSeconds).toBeUndefined()
    expect(b.status).toBe(503)
  })

  it('gives a generic ApiError for a non-problem error response', async () => {
    fetchMock.mockResolvedValue(new Response('<html>bad gateway</html>', { status: 502 }))
    const err = await apiFetch('/v1/x').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err).toMatchObject({ status: 502, title: 'Request failed (HTTP 502)' })
    expect((err as ApiError).requestId).toBeUndefined()
  })

  it('maps a network failure to status 0', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    const err = await apiFetch('/v1/x').catch((e: unknown) => e)
    expect(err).toMatchObject({ status: 0 })
  })

  it('times out with status 0 and a clear title', async () => {
    vi.useFakeTimers()
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          const abort = () => reject(new DOMException('aborted', 'AbortError'))
          if (init?.signal?.aborted) abort() // like real fetch: an already-aborted signal rejects
          init?.signal?.addEventListener('abort', abort)
        }),
    )
    const pending = apiFetch('/v1/slow').catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(apiTimeoutMs + 1)
    const err = await pending
    expect(err).toBeInstanceOf(ApiError)
    expect(err).toMatchObject({ status: 0 })
    expect((err as ApiError).title).toMatch(/timed out/)
  })

  it('maps a getIdToken failure to status 0 without calling fetch', async () => {
    authMock.auth.currentUser = {
      getIdToken: () => Promise.reject(new Error('token refresh failed')),
    }
    const err = await apiFetch('/v1/me').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err).toMatchObject({ status: 0, title: 'Could not authenticate' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('honours a caller abort', async () => {
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          const abort = () => reject(new DOMException('aborted', 'AbortError'))
          if (init?.signal?.aborted) abort() // like real fetch: an already-aborted signal rejects
          init?.signal?.addEventListener('abort', abort)
        }),
    )
    const ctl = new AbortController()
    const pending = apiFetch('/v1/x', { signal: ctl.signal }).catch((e: unknown) => e)
    ctl.abort()
    const err = await pending
    expect(err).not.toBeInstanceOf(ApiError)
    expect((err as Error).name).toBe('AbortError')
  })
})
