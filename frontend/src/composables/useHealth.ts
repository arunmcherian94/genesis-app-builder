import { onScopeDispose, ref } from 'vue'
import { apiBaseUrl, healthTimeoutMs } from '@/config'

export type HealthState = 'loading' | 'ok' | 'error'

export function useHealth() {
  const state = ref<HealthState>('loading')
  const error = ref<string | null>(null)
  let inFlight: AbortController | null = null

  // Unmounting aborts the request (its timer is cleared in `finally`); the aborted call
  // then sees `inFlight !== controller` and returns without touching state.
  onScopeDispose(() => {
    inFlight?.abort()
    inFlight = null
  })

  async function refresh(): Promise<void> {
    inFlight?.abort() // a newer call supersedes an older one still in flight
    const controller = new AbortController()
    inFlight = controller
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, healthTimeoutMs)
    state.value = 'loading'
    error.value = null
    try {
      const res = await fetch(`${apiBaseUrl}/v1/health`, { signal: controller.signal })
      if (!res.ok) throw new Error(`Health check failed with HTTP ${res.status}`)
      const body: unknown = await res.json()
      const status = (body as { status?: unknown } | null)?.status
      if (status !== 'ok') throw new Error('Health check returned an unexpected body')
      if (inFlight === controller) state.value = 'ok'
    } catch (e) {
      if (inFlight !== controller) return // superseded: the newer call owns the state
      state.value = 'error'
      error.value = timedOut
        ? `Health check timed out after ${healthTimeoutMs} ms`
        : e instanceof Error
          ? e.message
          : 'Health check failed'
    } finally {
      clearTimeout(timer)
    }
  }

  return { state, error, refresh }
}
