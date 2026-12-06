import { onScopeDispose, readonly, ref, watch } from 'vue'
import { collection, onSnapshot, type Unsubscribe } from 'firebase/firestore'
import { useAuth } from '@/composables/useAuth'
import { db } from '@/lib/firebase'

export type LocationStatus = 'connected' | 'needs_reconnect'

export interface ConnectedLocation {
  locationId: string
  locationName: string | null
  status: LocationStatus
  connectedAt: Date | null
}

function toDate(v: unknown): Date | null {
  // Firestore Timestamps have toDate(); anything else is ignored.
  const fn = (v as { toDate?: unknown } | null)?.toDate
  return typeof fn === 'function' ? (fn.call(v) as Date) : null
}

/** Anything other than a known-good status is treated as needing a reconnect (the safe side). */
function toStatus(v: unknown): LocationStatus {
  return v === 'connected' ? 'connected' : 'needs_reconnect'
}

/**
 * Live list of the signed-in user's connected sub-accounts, read straight from Firestore.
 * Re-subscribes when the user changes; unsubscribes on sign-out and when the scope is disposed.
 */
export function useLocations() {
  const { user } = useAuth()
  const locations = ref<ConnectedLocation[]>([])
  const loading = ref(true)
  const error = ref<string | null>(null)
  let unsubscribe: Unsubscribe | null = null

  function stop() {
    unsubscribe?.()
    unsubscribe = null
  }

  function subscribe(uid: string | null) {
    stop()
    locations.value = []
    error.value = null
    if (!uid) {
      loading.value = false
      return
    }
    loading.value = true
    unsubscribe = onSnapshot(
      collection(db, 'users', uid, 'locations'),
      (snap) => {
        locations.value = snap.docs
          .map((d) => {
            const data = d.data()
            return {
              locationId: d.id,
              locationName: typeof data.locationName === 'string' ? data.locationName : null,
              status: toStatus(data.status),
              connectedAt: toDate(data.connectedAt),
            }
          })
          .sort((a, b) =>
            (a.locationName ?? a.locationId).localeCompare(b.locationName ?? b.locationId),
          )
        loading.value = false
        error.value = null
      },
      () => {
        // Never show the raw Firestore message.
        error.value = 'Could not load your sub-accounts.'
        loading.value = false
      },
    )
  }

  watch(() => user.value?.uid ?? null, subscribe, { immediate: true })

  /** Listens again after an error (a Firestore listener stops for good once it fails). */
  function retry() {
    subscribe(user.value?.uid ?? null)
  }

  onScopeDispose(stop)

  return { locations: readonly(locations), loading, error, retry }
}
