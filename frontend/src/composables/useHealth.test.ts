import { effectScope } from 'vue'
import { healthTimeoutMs } from '@/config'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useHealth } from './useHealth'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('useHealth', () => {
  const fetchMock = vi.fn<typeof fetch>()

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    fetchMock.mockReset()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('starts in the loading state', () => {
    expect(useHealth().state.value).toBe('loading')
  })

  it('ok', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: 'ok' }))
    const { state, error, refresh } = useHealth()
    await refresh()
    expect(state.value).toBe('ok')
    expect(error.value).toBeNull()
    const url = String(fetchMock.mock.calls[0]?.[0])
    expect(url).toMatch(/^https?:\/\/.+\/v1\/health$/) // absolute function URL, not a relative path
  })

  it('error on a non-2xx response', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: 'ok' }, 503))
    const { state, error, refresh } = useHealth()
    await refresh()
    expect(state.value).toBe('error')
    expect(error.value).toContain('503')
  })

  it('error when the body status is not "ok"', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: 'degraded' }))
    const { state, refresh } = useHealth()
    await refresh()
    expect(state.value).toBe('error')
  })

  it('error on a network failure', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    const { state, error, refresh } = useHealth()
    await refresh()
    expect(state.value).toBe('error')
    expect(error.value).toBe('Failed to fetch')
  })

  it('error on timeout', async () => {
    vi.useFakeTimers()
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError')),
          )
        }),
    )
    const { state, error, refresh } = useHealth()
    const pending = refresh()
    await vi.advanceTimersByTimeAsync(healthTimeoutMs)
    await pending
    expect(state.value).toBe('error')
    expect(error.value).toContain('timed out')
  })

  // fetch mock that never settles until its signal aborts, then rejects like the real one
  function hangUntilAborted(): { signal: () => AbortSignal | undefined } {
    let captured: AbortSignal | undefined
    fetchMock.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          captured = init?.signal ?? undefined
          captured?.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError')),
          )
        }),
    )
    return { signal: () => captured }
  }

  it('a newer refresh wins over an older in-flight one', async () => {
    const first = hangUntilAborted()
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: 'ok' }))
    const { state, error, refresh } = useHealth()
    const older = refresh()
    const newer = refresh()
    await Promise.all([older, newer])
    expect(first.signal()?.aborted).toBe(true)
    expect(state.value).toBe('ok')
    expect(error.value).toBeNull()
  })

  it('aborts the request when the scope is disposed', async () => {
    const call = hangUntilAborted()
    const scope = effectScope()
    const health = scope.run(() => useHealth())!
    const pending = health.refresh()
    expect(call.signal()?.aborted).toBe(false)
    scope.stop()
    await pending
    expect(call.signal()?.aborted).toBe(true)
    expect(health.state.value).toBe('loading') // the abort did not flip it to error
    expect(health.error.value).toBeNull()
  })

  it('recovers from error on the next refresh', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: 'ok' }))
    const { state, error, refresh } = useHealth()
    await refresh()
    expect(state.value).toBe('error')
    await refresh()
    expect(state.value).toBe('ok')
    expect(error.value).toBeNull()
  })
})
