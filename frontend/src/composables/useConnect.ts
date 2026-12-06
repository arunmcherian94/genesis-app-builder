import { ref, type Ref } from 'vue'
import type { LocationQuery, RouteLocationNormalizedLoaded, Router } from 'vue-router'
import type { components } from '@/generated/api'
import { ApiError, apiFetch } from '@/lib/api'

type OAuthStart = components['schemas']['OAuthStart']

const CONNECT_ERROR_MESSAGES: Record<string, string> = {
  invalid_state: 'The connection link expired or was already used. Try again.',
  denied: 'Connection was cancelled',
  company_token: 'Pick a sub-account, not the agency',
  limit_reached: "You've reached the limit of connected sub-accounts",
  exchange_failed: "HighLevel didn't complete the connection. Try again.",
}
const GENERIC_CONNECT_ERROR = 'The connection did not complete. Try again.'

export type CallbackResult =
  | { type: 'connected'; locationId: string }
  | { type: 'error'; message: string }

function firstString(v: LocationQuery[string] | undefined): string | null {
  const s = Array.isArray(v) ? v[0] : v
  return typeof s === 'string' && s !== '' ? s : null
}

/** Reads `?connected` / `?connectError` from a query. Error wins if both are present. */
export function parseCallbackResult(query: LocationQuery): CallbackResult | null {
  const errorKind = firstString(query.connectError)
  if (errorKind) {
    return { type: 'error', message: CONNECT_ERROR_MESSAGES[errorKind] ?? GENERIC_CONNECT_ERROR }
  }
  const locationId = firstString(query.connected)
  return locationId ? { type: 'connected', locationId } : null
}

/**
 * Parses the callback result and removes only its own query params (others are kept), so a
 * refresh does not show the message again. Returns null when there is nothing to show.
 */
export function readCallbackResult(
  route: RouteLocationNormalizedLoaded,
  router: Pick<Router, 'replace'>,
): CallbackResult | null {
  const result = parseCallbackResult(route.query)
  if (!result) return null
  const { connected: _connected, connectError: _connectError, ...rest } = route.query
  void router.replace({ query: rest })
  return result
}

function connectErrorText(e: unknown): string {
  if (e instanceof ApiError) {
    const base = e.detail ?? e.title
    return e.requestId ? `${base} (request ID: ${e.requestId})` : base
  }
  return 'Could not start the connection. Try again.'
}

/** Starts the HighLevel connect flow. `navigate` is injectable so tests do not leave the page. */
export function useConnect(navigate: (url: string) => void = (url) => window.location.assign(url)) {
  const pending = ref(false)
  const error: Ref<string | null> = ref(null)

  async function connect(): Promise<void> {
    if (pending.value) return
    pending.value = true
    error.value = null
    try {
      const { authorizeUrl } = await apiFetch<OAuthStart>('/v1/oauth/start', { method: 'POST' })
      navigate(authorizeUrl)
      // Stay `pending` once we navigate away: the page is going to unload.
    } catch (e) {
      error.value = connectErrorText(e)
      pending.value = false
    }
  }

  return { connect, pending, error }
}
