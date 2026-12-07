import type { components } from '@/generated/api'
import { apiBaseUrl, apiTimeoutMs } from '@/config'
import { auth } from '@/lib/firebase'

type Problem = components['schemas']['Problem']

/** An API failure. `status` 0 means no HTTP response (timeout or network). */
export class ApiError extends Error {
  readonly status: number
  readonly type?: string
  readonly title: string
  readonly detail?: string
  readonly requestId?: string
  readonly errors?: Problem['errors']

  constructor(init: {
    status: number
    title: string
    type?: string
    detail?: string
    requestId?: string
    errors?: Problem['errors']
  }) {
    super(init.detail ?? init.title)
    this.name = 'ApiError'
    this.status = init.status
    this.title = init.title
    this.type = init.type
    this.detail = init.detail
    this.requestId = init.requestId
    this.errors = init.errors
  }
}

function isProblem(body: unknown): body is Problem {
  return typeof body === 'object' && body !== null && 'title' in body && 'status' in body
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)

  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, apiTimeoutMs)
  const callerSignal = init.signal
  const onCallerAbort = () => controller.abort()
  if (callerSignal?.aborted) controller.abort()
  else callerSignal?.addEventListener('abort', onCallerAbort, { once: true })

  try {
    // getIdToken() returns the cached token and refreshes it by itself when near expiry.
    let token: string | undefined
    try {
      token = await auth.currentUser?.getIdToken()
    } catch {
      throw new ApiError({ status: 0, title: 'Could not authenticate' })
    }
    if (token) headers.set('Authorization', `Bearer ${token}`)
    const res = await fetch(`${apiBaseUrl}${path}`, {
      ...init,
      headers,
      signal: controller.signal,
    })
    if (!res.ok) {
      const isProblemJson = res.headers.get('Content-Type')?.includes('application/problem+json')
      const body: unknown = isProblemJson ? await res.json().catch(() => null) : null
      if (isProblem(body)) throw new ApiError(body)
      throw new ApiError({ status: res.status, title: `Request failed (HTTP ${res.status})` })
    }
    // 204 No Content (e.g. DELETE) has no body; parsing it would throw.
    if (res.status === 204) return undefined as T
    return (await res.json()) as T
  } catch (e) {
    if (e instanceof ApiError) throw e
    if (timedOut) {
      throw new ApiError({ status: 0, title: `Request timed out after ${apiTimeoutMs} ms` })
    }
    if (callerSignal?.aborted) throw e // the caller cancelled: let the AbortError through
    throw new ApiError({ status: 0, title: 'Network error, check your connection' })
  } finally {
    clearTimeout(timer)
    callerSignal?.removeEventListener('abort', onCallerAbort)
  }
}
