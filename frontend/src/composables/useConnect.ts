import { getCurrentScope, onScopeDispose, ref, type Ref } from 'vue'
import type { LocationQuery, RouteLocationNormalizedLoaded, Router } from 'vue-router'
import type { components } from '@/generated/api'
import { oauthAuthorizeHosts, oauthBindingMaxAgeSeconds } from '@/config'
import { ApiError, apiFetch } from '@/lib/api'

type OAuthStart = components['schemas']['OAuthStart']

const CONNECT_ERROR_MESSAGES: Record<string, string> = {
  invalid_state: 'The connection link expired or was already used. Try again.',
  denied: 'Connection was cancelled',
  company_token: 'Pick a sub-account, not the agency',
  limit_reached: "You've reached the limit of connected sub-accounts",
  browser_mismatch:
    'This connection was started in a different browser or session. Try again here.',
  exchange_failed: "HighLevel didn't complete the connection. Try again.",
}
const GENERIC_CONNECT_ERROR = 'The connection did not complete. Try again.'

export type CallbackResult =
  { type: 'connected'; locationId: string } | { type: 'error'; message: string }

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
  setCookie: SetCookie = defaultSetCookie,
): CallbackResult | null {
  const result = parseCallbackResult(route.query)
  if (!result) return null
  // The flow is over, so the binding cookie has done its job. Not on browser_mismatch: then the
  // cookie belongs to this browser's own connect, which may still finish (the server does the same).
  if (route.query.connectError !== 'browser_mismatch') {
    setCookie(`${BINDING_COOKIE}=; Path=${BINDING_COOKIE_PATH}; Max-Age=0; SameSite=Lax; Secure`)
  }
  const { connected: _connected, connectError: _connectError, ...rest } = route.query
  void router.replace({ query: rest })
  return result
}

export type SetCookie = (cookie: string) => void
const defaultSetCookie: SetCookie = (cookie) => {
  document.cookie = cookie
}

// Browser binding: `browserBinding` is the OAuth `state` itself (random, single-use). We keep it
// in a cookie sent only to the callback URL; the callback requires it to equal the `state`
// HighLevel hands back. This ties
// the connect flow to this browser, so a connect link someone else started cannot be finished
// here (login CSRF). `__session` is the only cookie Firebase Hosting forwards to functions, and
// the callback runs on our Hosting domain.
const BINDING_COOKIE = '__session'
const BINDING_COOKIE_PATH = '/v1/oauth/callback'

/** Returns the URL only if it is https and on the allow-list; otherwise null. */
function safeAuthorizeUrl(raw: string): string | null {
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' && oauthAuthorizeHosts.includes(u.hostname.toLowerCase())
      ? u.toString()
      : null
  } catch {
    return null
  }
}

/**
 * Message for the `?connected=` banner. Only shown for an id that is really in the user's list,
 * so a crafted link cannot display arbitrary text. While the list is loading it stays generic.
 */
export function connectedMessage(
  result: CallbackResult | null,
  locations: readonly { locationId: string; locationName: string | null }[],
  loading: boolean,
): string | null {
  if (result?.type !== 'connected') return null
  if (loading) return 'Connected.'
  const match = locations.find((l) => l.locationId === result.locationId)
  return match ? `Connected: ${match.locationName ?? match.locationId}` : null
}

function connectErrorText(e: unknown): string {
  if (e instanceof ApiError) {
    const base = e.detail ?? e.title
    return e.requestId ? `${base} (request ID: ${e.requestId})` : base
  }
  return 'Could not start the connection. Try again.'
}

/**
 * Starts the HighLevel connect flow. `navigate` and `setCookie` are injectable so tests neither
 * leave the page nor touch real cookies.
 */
export function useConnect(
  navigate: (url: string) => void = (url) => window.location.assign(url),
  setCookie: SetCookie = defaultSetCookie,
) {
  const pending = ref(false)
  const error: Ref<string | null> = ref(null)

  // Coming back with the browser's Back button can restore this page from the back/forward
  // cache with `pending` still true; reset it so the button works again.
  function onPageShow(e: PageTransitionEvent) {
    if (e.persisted) pending.value = false
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('pageshow', onPageShow)
    if (getCurrentScope()) {
      onScopeDispose(() => window.removeEventListener('pageshow', onPageShow))
    }
  }

  async function connect(): Promise<void> {
    if (pending.value) return
    pending.value = true
    error.value = null
    try {
      const { authorizeUrl, browserBinding } = await apiFetch<OAuthStart>('/v1/oauth/start', {
        method: 'POST',
      })
      const url = safeAuthorizeUrl(authorizeUrl)
      if (!url) {
        error.value = 'Could not start the connection. Try again.'
        pending.value = false
        return
      }
      setCookie(
        `${BINDING_COOKIE}=${browserBinding}; Path=${BINDING_COOKIE_PATH}; Max-Age=${oauthBindingMaxAgeSeconds}; SameSite=Lax; Secure`,
      )
      navigate(url)
      // Stay `pending` once we navigate away: the page is going to unload.
    } catch (e) {
      error.value = connectErrorText(e)
      pending.value = false
    }
  }

  return { connect, pending, error }
}
