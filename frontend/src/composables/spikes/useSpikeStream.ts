// Spikes (S1 only, removed before merge): streamed fetch (spike a) and the
// run record that proves the server kept working after a disconnect (spike b).
import { ref } from 'vue'
import { apiBaseUrl } from '@/config'
import { createSseParser } from './parseSse'

const STORAGE_KEY = 'genesis.spikes.lastRunId'
/** How many tokens to keep at the start of the list; the rest keep a short tail. */
const HEAD_TOKENS = 10
const TAIL_TOKENS = 5

export interface TokenRow {
  i: number
  /** Server clock: ms since the stream started. */
  serverMs: number
  /** Client clock: ms since the request was sent. */
  clientMs: number
}

export function useSpikeStream() {
  const runId = ref<string | null>(localStorage.getItem(STORAGE_KEY))
  const running = ref(false)
  const tokenCount = ref(0)
  const firstTokenMs = ref<number | null>(null)
  const head = ref<TokenRow[]>([])
  const tail = ref<TokenRow[]>([])
  const doneTicks = ref<number | null>(null)
  const error = ref<string | null>(null)
  const runDoc = ref<string | null>(null)

  async function start(): Promise<void> {
    running.value = true
    tokenCount.value = 0
    firstTokenMs.value = null
    head.value = []
    tail.value = []
    doneTicks.value = null
    error.value = null
    runDoc.value = null
    const t0 = performance.now()
    try {
      const res = await fetch(`${apiBaseUrl}/v1/spikes/stream`, { method: 'POST' })
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
      // res.body is a ReadableStream of bytes; each read() resolves as soon as
      // the next chunk arrives, so we can show tokens while the response is open.
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      const parse = createSseParser()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const now = performance.now() - t0
        for (const ev of parse(decoder.decode(value, { stream: true }))) {
          const data = ev.data as Record<string, number | string>
          if (ev.event === 'start') {
            runId.value = String(data.runId)
            localStorage.setItem(STORAGE_KEY, runId.value)
          } else if (ev.event === 'token') {
            tokenCount.value += 1
            firstTokenMs.value ??= Math.round(now)
            const row: TokenRow = {
              i: Number(data.i),
              serverMs: Number(data.t),
              clientMs: Math.round(now),
            }
            if (head.value.length < HEAD_TOKENS) head.value.push(row)
            else tail.value = [...tail.value, row].slice(-TAIL_TOKENS)
          } else if (ev.event === 'done') {
            doneTicks.value = Number(data.ticks)
          }
        }
      }
    } catch (e) {
      error.value = e instanceof Error ? `${e.name}: ${e.message}` : 'stream failed'
    } finally {
      running.value = false
    }
  }

  async function checkRun(): Promise<void> {
    if (!runId.value) return
    try {
      const res = await fetch(`${apiBaseUrl}/v1/spikes/stream/${runId.value}`)
      runDoc.value = JSON.stringify(await res.json(), null, 2)
    } catch (e) {
      runDoc.value = e instanceof Error ? `${e.name}: ${e.message}` : 'check failed'
    }
  }

  return {
    runId,
    running,
    tokenCount,
    firstTokenMs,
    head,
    tail,
    doneTicks,
    error,
    runDoc,
    start,
    checkRun,
  }
}
