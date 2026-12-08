import { computed, onScopeDispose, readonly, ref, watch, type Ref } from 'vue'
import { collection, onSnapshot, query, where, type Unsubscribe } from 'firebase/firestore'
import { useAuth } from '@/composables/useAuth'
import { SERVER_OWNED_PATHS } from '@/config'
import { apiFetch, ApiError } from '@/lib/api'
import { db } from '@/lib/firebase'

const DEFAULT_FILE = 'src/App.vue'

export interface WorkspaceFilesOptions {
  /** True while a generation runs: every file is read-only. */
  isRunning: Ref<boolean>
  /** Live text per path being written by the current run (reactive map from useGeneration). */
  streamBuffers: ReadonlyMap<string, string>
}

/**
 * The editor's file state for one project: saved contents (live from Firestore, always keyed by
 * the `path` field), the user's unsaved drafts, open tabs, and saving. A Firestore update never
 * replaces a draft; when it matches the draft, the draft is dropped (the edit is now saved).
 */
export function useWorkspaceFiles(projectId: string, opts: WorkspaceFilesOptions) {
  const { user } = useAuth()
  const saved = ref<Record<string, string>>({})
  const drafts = ref<Record<string, string>>({})
  const openTabs = ref<string[]>([])
  const activeTab = ref<string | null>(null)
  const savingPaths = ref<Record<string, boolean>>({})
  const saveErrors = ref<Record<string, string>>({})
  const loading = ref(true)
  const error = ref<string | null>(null)
  let unsubscribe: Unsubscribe | null = null

  function stop() {
    unsubscribe?.()
    unsubscribe = null
  }

  function openTab(path: string) {
    if (!openTabs.value.includes(path)) openTabs.value = [...openTabs.value, path]
    activeTab.value = path
  }

  function closeTab(path: string) {
    const i = openTabs.value.indexOf(path)
    if (i === -1) return
    openTabs.value = openTabs.value.filter((p) => p !== path)
    if (activeTab.value === path) {
      activeTab.value = openTabs.value[Math.min(i, openTabs.value.length - 1)] ?? null
    }
  }

  /**
   * Closes tabs whose file no longer exists: not saved, not being streamed, without a draft and
   * not in `keep`. Runs after every files snapshot. When a run ends, the caller passes the files
   * the run wrote as `keep`: the run's `done` event usually arrives before the snapshot that
   * brings them in, and their tabs must survive until it does.
   */
  function reconcileTabs(keep: readonly string[] = []) {
    for (const p of openTabs.value) {
      if (
        !(p in saved.value) &&
        !opts.streamBuffers.has(p) &&
        !(p in drafts.value) &&
        !keep.includes(p)
      )
        closeTab(p)
    }
  }

  function subscribe(uid: string | null) {
    stop()
    saved.value = {}
    error.value = null
    if (!uid) {
      loading.value = false
      return
    }
    loading.value = true
    unsubscribe = onSnapshot(
      query(collection(db, `projects/${projectId}/files`), where('ownerId', '==', uid)),
      (snap) => {
        const next: Record<string, string> = {}
        for (const d of snap.docs) {
          const data = d.data()
          // The path field, never the document ID.
          if (typeof data.path !== 'string') continue
          next[data.path] = typeof data.content === 'string' ? data.content : ''
        }
        saved.value = next
        // A remote update never replaces a draft; one that matches it means the edit landed.
        const kept = { ...drafts.value }
        for (const [p, text] of Object.entries(kept)) {
          if (next[p] === text) delete kept[p]
        }
        drafts.value = kept
        reconcileTabs()
        if (openTabs.value.length === 0) {
          const first = DEFAULT_FILE in next ? DEFAULT_FILE : Object.keys(next).sort()[0]
          if (first !== undefined) openTab(first)
        }
        loading.value = false
        error.value = null
      },
      () => {
        // Never show the raw Firestore message.
        error.value = 'Could not load the files.'
        loading.value = false
      },
    )
  }

  watch(() => user.value?.uid ?? null, subscribe, { immediate: true })

  function retry() {
    subscribe(user.value?.uid ?? null)
  }

  onScopeDispose(stop)

  const paths = computed(() =>
    [...new Set([...Object.keys(saved.value), ...opts.streamBuffers.keys()])].sort(),
  )

  function isStreaming(path: string): boolean {
    return opts.streamBuffers.has(path)
  }

  function displayed(path: string): string {
    return opts.streamBuffers.get(path) ?? drafts.value[path] ?? saved.value[path] ?? ''
  }

  function isReadOnly(path: string): boolean {
    return SERVER_OWNED_PATHS.includes(path) || opts.isRunning.value || !(path in saved.value)
  }

  function setDraft(path: string, text: string) {
    if (isReadOnly(path)) return
    drafts.value = { ...drafts.value, [path]: text }
  }

  function isDirty(path: string): boolean {
    const d = drafts.value[path]
    return d !== undefined && d !== saved.value[path]
  }

  const dirtyPaths = computed(() => Object.keys(drafts.value).filter(isDirty).sort())
  const anyDirty = computed(() => dirtyPaths.value.length > 0)

  function saving(path: string): boolean {
    return savingPaths.value[path] === true
  }

  function saveError(path: string): string | null {
    return saveErrors.value[path] ?? null
  }

  function clearDraft(path: string) {
    const { [path]: _gone, ...rest } = drafts.value
    drafts.value = rest
  }

  async function save(path: string): Promise<boolean> {
    const content = drafts.value[path]
    if (content === undefined || saving(path)) return false
    savingPaths.value = { ...savingPaths.value, [path]: true }
    const { [path]: _e, ...restErrors } = saveErrors.value
    saveErrors.value = restErrors
    try {
      await apiFetch(`/v1/projects/${encodeURIComponent(projectId)}/files`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, content }),
      })
      // The saved text becomes the baseline now; Firestore will confirm it. If the user kept
      // typing during the save, that newer draft stays.
      saved.value = { ...saved.value, [path]: content }
      if (drafts.value[path] === content) clearDraft(path)
      return true
    } catch (e) {
      saveErrors.value = {
        ...saveErrors.value,
        [path]:
          e instanceof ApiError ? (e.detail ?? e.title) : 'Could not save the file. Try again.',
      }
      return false
    } finally {
      const { [path]: _s, ...rest } = savingPaths.value
      savingPaths.value = rest
    }
  }

  function discard(path: string) {
    clearDraft(path)
    const { [path]: _e, ...rest } = saveErrors.value
    saveErrors.value = rest
  }

  return {
    // The saved files (path -> content), read-only: what the preview runs.
    saved: readonly(saved),
    paths,
    openTabs,
    activeTab,
    openTab,
    closeTab,
    reconcileTabs,
    displayed,
    setDraft,
    isDirty,
    dirtyPaths,
    anyDirty,
    isReadOnly,
    isStreaming,
    save,
    saving,
    saveError,
    discard,
    loading,
    error,
    retry,
  }
}
