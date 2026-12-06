import { onScopeDispose, ref } from 'vue'
import type { components } from '@/generated/api'
import { ApiError, apiFetch } from '@/lib/api'

type Me = components['schemas']['Me']

export function useMe() {
  const data = ref<Me | null>(null)
  const loading = ref(false)
  const error = ref<ApiError | null>(null)
  let inFlight: AbortController | null = null

  // Unmounting aborts the request; the aborted call sees it was superseded and stays silent.
  onScopeDispose(() => {
    inFlight?.abort()
    inFlight = null
  })

  async function load(): Promise<void> {
    inFlight?.abort() // a newer call supersedes an older one
    const controller = new AbortController()
    inFlight = controller
    loading.value = true
    error.value = null
    try {
      const me = await apiFetch<Me>('/v1/me', { signal: controller.signal })
      if (inFlight === controller) data.value = me
    } catch (e) {
      if (inFlight !== controller) return
      error.value =
        e instanceof ApiError ? e : new ApiError({ status: 0, title: 'Could not load your profile' })
    } finally {
      if (inFlight === controller) loading.value = false
    }
  }

  return { data, loading, error, load }
}
