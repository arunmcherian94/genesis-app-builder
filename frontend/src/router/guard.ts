import type { RouteLocationNormalized, RouteLocationRaw } from 'vue-router'

export const DEFAULT_ROUTE = '/dashboard'

export interface GuardDeps {
  /** Resolves once Firebase has restored (or found no) session. */
  authReady: Promise<void>
  /** Current signed-in state, read after `authReady`. */
  isSignedIn: () => boolean
}

/** Only same-site paths: one leading `/`, not `//host`, no backslash tricks, no scheme. */
export function safeRedirect(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return null
  if ([...raw].some((ch) => ch.charCodeAt(0) < 0x20)) return null // control chars
  return raw
}

export function createAuthGuard(deps: GuardDeps) {
  return async function guard(to: RouteLocationNormalized): Promise<true | RouteLocationRaw> {
    // Wait for Firebase to restore the session first, so a refresh doesn't flash /login.
    await deps.authReady
    const signedIn = deps.isSignedIn()

    if (to.meta.requiresAuth && !signedIn) {
      return { path: '/login', query: { redirect: to.fullPath } }
    }
    if (to.meta.guestOnly && signedIn) {
      return safeRedirect(to.query.redirect) ?? DEFAULT_ROUTE
    }
    return true
  }
}
