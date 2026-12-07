import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/firebase', () => ({
  auth: { currentUser: { getIdToken: async () => 'tok-1' } },
}))

import { generationConnectTimeoutMs, generationIdleTimeoutMs } from '@/config'
import { ApiError } from '@/lib/api'
import { startGenerationStream, type GenerationStreamEvent } from './useGenerationStream'

/** A response body the test writes to piece by piece; aborting the request errors it, like fetch. */
function streamResponse(signal?: AbortSignal | null) {
  let ctl!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      ctl = c
    },
  })
  signal?.addEventListener('abort', () => ctl.error(new DOMException('aborted', 'AbortError')))
  const enc = new TextEncoder()
  return {
    response: new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }),
    push: (text: string) => ctl.enqueue(enc.encode(text)),
    close: () => ctl.close(),
  }
}

const sse = (event: string, data: unknown, id = 1) =>
  `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`

const meta = { generationId: 'g1', projectId: 'p1', protocol: 1 }
const done = {
  generationId: 'g1',
  status: 'completed',
  reason: null,
  summary: 'Built it',
  refusal: null,
  snapshotId: 's1',
  changedFiles: [],
  scopes: [],
  failures: [],
  usage: { inputTokens: 1, outputTokens: 2, costUsd: 0.01, durationMs: 5 },
}

describe('startGenerationStream', () => {
  const fetchMock = vi.fn<typeof fetch>()

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => {
    fetchMock.mockReset()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  /** Starts a stream whose body the test controls. */
  function start() {
    let body!: ReturnType<typeof streamResponse>
    fetchMock.mockImplementation(async (_url, init) => {
      body = streamResponse(init?.signal)
      return body.response
    })
    const events: GenerationStreamEvent[] = []
    const ended = startGenerationStream('p1', 'make a dashboard', (e) => events.push(e))
    // Wait until fetch has been called and the body exists.
    const ready = vi.waitFor(() => expect(body).toBeDefined()).then(() => body)
    return { events, ended, ready }
  }

  it('posts the prompt with the login header and asks for an event stream', async () => {
    const { ended, ready } = start()
    const body = await ready
    body.push(sse('done', done))
    await ended
    const [url, init] = fetchMock.mock.calls[0]!
    expect(String(url)).toMatch(/\/v1\/projects\/p1\/generations$/)
    expect(init?.method).toBe('POST')
    const headers = new Headers(init?.headers)
    expect(headers.get('Authorization')).toBe('Bearer tok-1')
    expect(headers.get('Accept')).toBe('text/event-stream')
    expect(headers.get('Content-Type')).toBe('application/json')
    expect(JSON.parse(String(init?.body))).toEqual({ prompt: 'make a dashboard' })
  })

  it('parses events split across chunks', async () => {
    const { events, ended, ready } = start()
    const body = await ready
    const text = sse('meta', meta) + sse('token', { path: 'src/App.vue', text: 'ab\ncd' }, 2)
    for (let i = 0; i < text.length; i += 7) body.push(text.slice(i, i + 7))
    body.push(sse('done', done, 3).slice(0, 10))
    body.push(sse('done', done, 3).slice(10))
    const end = await ended
    expect(events).toEqual([
      { name: 'meta', data: meta },
      { name: 'token', data: { path: 'src/App.vue', text: 'ab\ncd' } },
    ])
    expect(end).toEqual({ kind: 'done', event: done })
  })

  it('two events in one chunk', async () => {
    const { events, ended, ready } = start()
    const body = await ready
    body.push(sse('meta', meta) + sse('stage', { name: 'checking', round: 0 }, 2))
    body.push(sse('done', done, 3))
    await ended
    expect(events.map((e) => e.name)).toEqual(['meta', 'stage'])
  })

  it('ignores heartbeat and unknown events', async () => {
    const { events, ended, ready } = start()
    const body = await ready
    body.push(sse('meta', meta))
    body.push(sse('heartbeat', {}, 2))
    body.push(sse('surprise', { x: 1 }, 3))
    body.push('event: plan\ndata: not json\n\n')
    body.push(': a comment\n\n')
    body.push(sse('file_end', { path: 'src/App.vue', bytes: 10 }, 4))
    body.push(sse('done', done, 5))
    const end = await ended
    expect(events.map((e) => e.name)).toEqual(['meta', 'file_end'])
    expect(end.kind).toBe('done')
  })

  it('ends with the error event', async () => {
    const { ended, ready } = start()
    const body = await ready
    const error = {
      type: 'https://x/problems/internal',
      title: 'Internal error',
      status: 500,
      detail: 'nothing was changed',
      instance: '/v1/projects/p1/generations',
      requestId: 'r1',
      generationId: 'g1',
    }
    body.push(sse('meta', meta) + sse('error', error, 2))
    expect(await ended).toEqual({ kind: 'error', event: error })
  })

  it('stream ends without done → interrupted', async () => {
    const { ended, ready } = start()
    const body = await ready
    body.push(sse('meta', meta))
    body.push('event: done\ndata: {"half":') // cut off mid-event
    body.close()
    expect(await ended).toEqual({ kind: 'interrupted', reason: 'closed', generationId: 'g1' })
  })

  it('a throwing event handler ends as client-error, not network', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    let body!: ReturnType<typeof streamResponse>
    fetchMock.mockImplementation(async (_url, init) => {
      body = streamResponse(init?.signal)
      return body.response
    })
    const seen: string[] = []
    const ended = startGenerationStream('p1', 'x', (e) => {
      seen.push(e.name)
      if (e.name === 'stage') throw new Error('bug in the page')
    })
    await vi.waitFor(() => expect(body).toBeDefined())
    body.push(sse('meta', meta) + sse('stage', { name: 'checking', round: 0 }, 2))
    expect(await ended).toEqual({
      kind: 'interrupted',
      reason: 'client-error',
      generationId: 'g1',
    })
    expect(seen).toEqual(['meta', 'stage'])
    expect(logged).toHaveBeenCalledOnce()
    logged.mockRestore()
  })

  it('no bytes for the idle timeout → interrupted', async () => {
    vi.useFakeTimers()
    const { ended, ready } = start()
    const body = await ready
    body.push(sse('meta', meta))
    await vi.advanceTimersByTimeAsync(generationIdleTimeoutMs - 1)
    body.push(sse('heartbeat', {}, 2)) // activity resets the timer
    await vi.advanceTimersByTimeAsync(generationIdleTimeoutMs - 1)
    let settled = false
    void ended.then(() => (settled = true))
    await vi.advanceTimersByTimeAsync(0)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(2)
    expect(await ended).toEqual({
      kind: 'interrupted',
      reason: 'idle-timeout',
      generationId: 'g1',
    })
  })

  it('pre-stream 429 → error with Retry-After', async () => {
    const problem = {
      type: 'https://x/problems/rate-limited',
      title: 'Too many requests',
      status: 429,
      detail: 'Try again in a minute.',
      requestId: 'r1',
    }
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(problem), {
        status: 429,
        headers: { 'Content-Type': 'application/problem+json', 'Retry-After': '60' },
      }),
    )
    const end = await startGenerationStream('p1', 'x', () => {})
    expect(end.kind).toBe('rejected')
    const error = (end as { error: ApiError }).error
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({
      status: 429,
      detail: 'Try again in a minute.',
      retryAfterSeconds: 60,
    })
  })

  it('no response headers within the connect timeout → rejected with status 0', async () => {
    vi.useFakeTimers()
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          )
        }),
    )
    const ended = startGenerationStream('p1', 'x', () => {})
    await vi.advanceTimersByTimeAsync(generationConnectTimeoutMs + 1)
    const end = await ended
    expect(end.kind).toBe('rejected')
    expect((end as { error: ApiError }).error).toMatchObject({ status: 0 })
  })

  it('a caller abort ends as aborted', async () => {
    let body!: ReturnType<typeof streamResponse>
    fetchMock.mockImplementation(async (_url, init) => {
      body = streamResponse(init?.signal)
      return body.response
    })
    const ctl = new AbortController()
    const ended = startGenerationStream('p1', 'x', () => {}, ctl.signal)
    await vi.waitFor(() => expect(body).toBeDefined())
    ctl.abort()
    expect(await ended).toEqual({ kind: 'aborted' })
  })
})
