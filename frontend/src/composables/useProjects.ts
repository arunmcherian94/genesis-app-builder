import { onScopeDispose, readonly, ref, watch } from 'vue'
import { collection, onSnapshot, orderBy, query, where, type Unsubscribe } from 'firebase/firestore'
import { useAuth } from '@/composables/useAuth'
import { db } from '@/lib/firebase'

export interface ProjectItem {
  id: string
  name: string
  description: string
  locationId: string
  createdAt: Date | null
}

function toDate(v: unknown): Date | null {
  // Firestore Timestamps have toDate(); anything else is ignored.
  const fn = (v as { toDate?: unknown } | null)?.toDate
  return typeof fn === 'function' ? (fn.call(v) as Date) : null
}

/**
 * Live list of the signed-in user's projects, read straight from Firestore.
 * Same lifecycle as useLocations: re-subscribes when the user changes, stops on sign-out and
 * when the scope is disposed.
 */
export function useProjects() {
  const { user } = useAuth()
  const projects = ref<ProjectItem[]>([])
  const loading = ref(true)
  const error = ref<string | null>(null)
  let unsubscribe: Unsubscribe | null = null

  function stop() {
    unsubscribe?.()
    unsubscribe = null
  }

  function subscribe(uid: string | null) {
    stop()
    projects.value = []
    error.value = null
    if (!uid) {
      loading.value = false
      return
    }
    loading.value = true
    // Both `where` filters are required: the Firestore rules only allow a list query that
    // provably returns just this user's non-deleted projects, and reject anything broader.
    // (orderBy createdAt is backed by a composite index in firestore.indexes.json.)
    const q = query(
      collection(db, 'projects'),
      where('ownerId', '==', uid),
      where('deletedAt', '==', null),
      orderBy('createdAt', 'desc'),
    )
    unsubscribe = onSnapshot(
      q,
      (snap) => {
        projects.value = snap.docs.map((d) => {
          const data = d.data()
          return {
            id: d.id,
            name: typeof data.name === 'string' ? data.name : '',
            description: typeof data.description === 'string' ? data.description : '',
            locationId: typeof data.locationId === 'string' ? data.locationId : '',
            createdAt: toDate(data.createdAt),
          }
        })
        loading.value = false
        error.value = null
      },
      () => {
        // Never show the raw Firestore message.
        error.value = 'Could not load your projects.'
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

  return { projects: readonly(projects), loading, error, retry }
}
