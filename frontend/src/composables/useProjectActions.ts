import { ref } from 'vue'
import type { components } from '@/generated/api'
import { ApiError, apiFetch } from '@/lib/api'

type Project = components['schemas']['Project']
type ProjectCreate = components['schemas']['ProjectCreate']
type ProjectUpdate = components['schemas']['ProjectUpdate']

function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    const base = e.detail ?? e.title
    return e.requestId ? `${base} (request ID: ${e.requestId})` : base
  }
  return 'Something went wrong. Try again.'
}

/**
 * Create / rename / delete a project through the API. The browser never writes Firestore: the
 * server does, and the live list (useProjects) updates by itself when the change lands.
 * Rename and delete resolve `true` on success and `false` on failure (message in `error`), so a
 * dialog can close only when it worked; create resolves the new project's ID, or null.
 */
export function useProjectActions() {
  const pending = ref(false)
  const error = ref<string | null>(null)

  async function run(call: () => Promise<unknown>): Promise<boolean> {
    if (pending.value) return false
    pending.value = true
    error.value = null
    try {
      await call()
      return true
    } catch (e) {
      error.value = errorText(e)
      return false
    } finally {
      pending.value = false
    }
  }

  const json = (method: string, body: unknown): RequestInit => ({
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

  async function create(input: ProjectCreate): Promise<string | null> {
    let id: string | null = null
    const ok = await run(async () => {
      id = (await apiFetch<Project>('/v1/projects', json('POST', input))).id
    })
    return ok ? id : null
  }

  function rename(id: string, input: ProjectUpdate): Promise<boolean> {
    return run(() => apiFetch(`/v1/projects/${encodeURIComponent(id)}`, json('PATCH', input)))
  }

  function remove(id: string): Promise<boolean> {
    return run(() => apiFetch(`/v1/projects/${encodeURIComponent(id)}`, { method: 'DELETE' }))
  }

  function clearError() {
    error.value = null
  }

  return { create, rename, remove, pending, error, clearError }
}
