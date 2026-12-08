import { onScopeDispose, readonly, ref, watch } from 'vue'
import { doc, onSnapshot, type Unsubscribe } from 'firebase/firestore'
import { useAuth } from '@/composables/useAuth'
import { db } from '@/lib/firebase'

export interface ProjectDetail {
  id: string
  name: string
  locationId: string
  /** Bumped by the server on every applied run and restore; the preview fetches a new pass then. */
  passVersion: number
  /** The newest snapshot ("Current" in the Snapshots sheet unless hand edits were saved since). */
  latestSnapshotId: string | null
  /** Hand edits were saved since the latest snapshot; they are kept before the next run or restore. */
  hasUnsnapshottedEdits: boolean
}

/**
 * Live view of one project. `notFound` covers a missing document, a soft-deleted one, and
 * permission-denied (someone else's project): the UI shows the same page for all three.
 * Same lifecycle as useProjects.
 */
export function useProject(projectId: string) {
  const { user } = useAuth()
  const project = ref<ProjectDetail | null>(null)
  const loading = ref(true)
  const notFound = ref(false)
  const error = ref<string | null>(null)
  let unsubscribe: Unsubscribe | null = null

  function stop() {
    unsubscribe?.()
    unsubscribe = null
  }

  function subscribe(uid: string | null) {
    stop()
    project.value = null
    notFound.value = false
    error.value = null
    if (!uid) {
      loading.value = false
      return
    }
    loading.value = true
    unsubscribe = onSnapshot(
      doc(db, 'projects', projectId),
      (snap) => {
        const data = snap.exists() ? snap.data() : undefined
        if (!data || (data.deletedAt ?? null) !== null) {
          project.value = null
          notFound.value = true
        } else {
          project.value = {
            id: snap.id,
            name: typeof data.name === 'string' ? data.name : '',
            locationId: typeof data.locationId === 'string' ? data.locationId : '',
            passVersion: Number.isInteger(data.passVersion) ? (data.passVersion as number) : 0,
            latestSnapshotId:
              typeof data.latestSnapshotId === 'string' ? data.latestSnapshotId : null,
            hasUnsnapshottedEdits: data.hasUnsnapshottedEdits === true,
          }
          notFound.value = false
        }
        error.value = null
        loading.value = false
      },
      (e) => {
        project.value = null
        if ((e as { code?: unknown } | null)?.code === 'permission-denied') {
          notFound.value = true
          error.value = null
        } else {
          // Never show the raw Firestore message.
          error.value = 'Could not load this project.'
        }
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

  return { project: readonly(project), loading, notFound, error, retry }
}
