import type { components } from '@/generated/api'
import { apiBaseUrl, generationConnectTimeoutMs, generationIdleTimeoutMs } from '@/config'
import { ApiError, authHeaders, toApiError } from '@/lib/api'
import { createSseParser } from '@/lib/sse'

type Schemas = components['schemas']

/** The progress events of a run, in the order the server sends them. */
export type GenerationStreamEvent =
  | { name: 'meta'; data: Schemas['GenerationMetaEvent'] }
  | { name: 'stage'; data: Schemas['GenerationStageEvent'] }
  | { name: 'plan'; data: Schemas['GenerationPlanEvent'] }
  | { name: 'file_start'; data: Schemas['GenerationFileStartEvent'] }
  | { name: 'token'; data: Schemas['GenerationTokenEvent'] }
  | { name: 'file_end'; data: Schemas['GenerationFileEndEvent'] }

/**
 * How a stream ended.
 * - `done` / `error`: the server's last event.
 * - `interrupted`: the stream stopped without either (closed, dropped, or silent for longer than
 *   the idle timeout). The run may still be going on the server; `generationId` comes from `meta`.
 * - `rejected`: no stream at all: a problem response (422, 409, 429, 503), a connect timeout, a
 *   network failure or a login failure, as an ApiError.
 * - `aborted`: the caller's signal fired.
 */
export type GenerationStreamEnd =
  | { kind: 'done'; event: Schemas['GenerationDoneEvent'] }
  | { kind: 'error'; event: Schemas['GenerationErrorEvent'] }
  | {
      kind: 'interrupted'
      reason: 'closed' | 'idle-timeout' | 'network'
      generationId: string | null
    }
  | { kind: 'rejected'; error: ApiError }
  | { kind: 'aborted' }

const PROGRESS_EVENTS: ReadonlySet<string> = new Set<GenerationStreamEvent['name']>([
  'meta',
  'stage',
  'plan',
  'file_start',
  'token',
  'file_end',
])

function parseData(raw: string): unknown {
  try {
    const value: unknown = JSON.parse(raw)
    return typeof value === 'object' && value !== null ? value : null
  } catch {
    return null
  }
}

/**
 * Starts a generation and reads its event stream (`POST /v1/projects/{id}/generations`).
 * Progress events go to `onEvent` as they arrive; the promise resolves with how the stream ended
 * and never rejects. `heartbeat` and unknown events are skipped (a heartbeat still counts as
 * activity for the idle timeout). Event payloads are trusted to match the API's types.
 */
export async function startGenerationStream(
  projectId: string,
  prompt: string,
  onEvent: (event: GenerationStreamEvent) => void,
  signal?: AbortSignal,
): Promise<GenerationStreamEnd> {
  const controller = new AbortController()
  let timedOut: 'connect' | 'idle' | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  const arm = (ms: number, which: 'connect' | 'idle') => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      timedOut = which
      controller.abort()
    }, ms)
  }
  const onCallerAbort = () => controller.abort()
  if (signal?.aborted) return { kind: 'aborted' }
  signal?.addEventListener('abort', onCallerAbort, { once: true })

  let generationId: string | null = null
  try {
    let res: Response
    try {
      const headers = await authHeaders()
      arm(generationConnectTimeoutMs, 'connect')
      res = await fetch(`${apiBaseUrl}/v1/projects/${encodeURIComponent(projectId)}/generations`, {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify({ prompt }),
        signal: controller.signal,
      })
    } catch (e) {
      if (signal?.aborted) return { kind: 'aborted' }
      if (e instanceof ApiError) return { kind: 'rejected', error: e }
      const title =
        timedOut === 'connect'
          ? `The server did not answer within ${generationConnectTimeoutMs} ms`
          : 'Network error, check your connection'
      return { kind: 'rejected', error: new ApiError({ status: 0, title }) }
    }

    if (!res.ok) {
      clearTimeout(timer)
      return { kind: 'rejected', error: await toApiError(res) }
    }
    if (res.body === null) return { kind: 'interrupted', reason: 'closed', generationId }

    let end: GenerationStreamEnd | null = null
    const parser = createSseParser(({ event, data }) => {
      if (end !== null) return
      if (event !== 'done' && event !== 'error' && !PROGRESS_EVENTS.has(event)) return
      const payload = parseData(data)
      if (payload === null) return // malformed data: skipped, like an unknown event
      if (event === 'done') {
        end = { kind: 'done', event: payload as Schemas['GenerationDoneEvent'] }
      } else if (event === 'error') {
        end = { kind: 'error', event: payload as Schemas['GenerationErrorEvent'] }
      } else {
        // The name was checked against PROGRESS_EVENTS; the payload is trusted to match it.
        const progress = { name: event, data: payload } as GenerationStreamEvent
        if (progress.name === 'meta') generationId = progress.data.generationId
        onEvent(progress)
      }
    })

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    arm(generationIdleTimeoutMs, 'idle')
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        arm(generationIdleTimeoutMs, 'idle')
        parser.feed(decoder.decode(value, { stream: true }))
        if (end !== null) break
      }
    } catch {
      if (signal?.aborted) return { kind: 'aborted' }
      const reason = timedOut === 'idle' ? 'idle-timeout' : 'network'
      return { kind: 'interrupted', reason, generationId }
    }
    if (end !== null) {
      reader.cancel().catch(() => {}) // the run is over; release the connection
      return end
    }
    parser.feed(decoder.decode())
    parser.end()
    // A last event may sit in the decoder's tail; `end` is set by the parser callback above.
    return (
      (end as GenerationStreamEnd | null) ?? {
        kind: 'interrupted',
        reason: 'closed',
        generationId,
      }
    )
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onCallerAbort)
  }
}
