import { computed, onScopeDispose, readonly, ref, watch, type Ref } from 'vue'
import {
  collection,
  limit,
  onSnapshot,
  orderBy,
  query,
  where,
  type Unsubscribe,
} from 'firebase/firestore'
import { useAuth } from '@/composables/useAuth'
import { snapshotListLimit } from '@/config'
import type { components } from '@/generated/api'
import { apiFetch, ApiError } from '@/lib/api'
import { db } from '@/lib/firebase'

type SnapshotRestored = components['schemas']['SnapshotRestored']

export type SnapshotSource = 'generation' | 'manual' | 'restore'

/** One row of the Snapshots sheet. The snapshot's files are never read into the row. */
export interface SnapshotRow {
  id: string
  source: SnapshotSource
  createdAt: Date | null
  fileCount: number
  generationId: string | null
}

export interface SnapshotsOptions {
  /** The sheet is open: the listener runs only then. */
  open: Ref<boolean>
  /** A generation is running. */
  isRunning: Ref<boolean>
  /** Some file has unsaved changes. */
  anyDirty: Ref<boolean>
}

const SOURCES: readonly string[] = ['generation', 'manual', 'restore']
const SOURCE_LABELS: Record<SnapshotSource, string> = {
  generation: 'Generation',
  manual: 'Manual',
  restore: 'Restore',
}

export function sourceLabel(source: SnapshotSource): string {
  return SOURCE_LABELS[source]
}

// What a row is, for the snapshots that have no run summary to show.
const SOURCE_NOTES: Record<SnapshotSource, string | null> = {
  generation: null,
  manual: 'Your hand edits, saved before they were replaced',
  restore: 'An earlier version, restored',
}

/** The row's description line for manual and restore snapshots (a generation shows its summary). */
export function sourceNote(source: SnapshotSource): string | null {
  return SOURCE_NOTES[source]
}

/**
 * The row for the project's newest snapshot gets the "Current" marker, unless hand edits were
 * saved since: then the files no longer match any snapshot and the "Your edits" row is current.
 */
export function isCurrent(
  row: { id: string },
  latestSnapshotId: string | null,
  hasUnsnapshottedEdits: boolean,
): boolean {
  return !hasUnsnapshottedEdits && latestSnapshotId !== null && row.id === latestSnapshotId
}

/** A run's summary for its snapshot row, trimmed; null when there is none. */
export function snapshotSummary(summary: string | null | undefined): string | null {
  const text = summary?.trim() ?? ''
  return text === '' ? null : text
}

// About two lines of the sheet's width: longer summaries start collapsed, with "Show more".
const SUMMARY_PREVIEW_CHARS = 110

/** Whether a summary is long enough to need "Show more" (more than two lines, or several paragraphs). */
export function summaryNeedsToggle(summary: string): boolean {
  return summary.length > SUMMARY_PREVIEW_CHARS || summary.includes('\n')
}

/** "8 Dec, 14:05" in the browser's locale; empty while the server time is still pending. */
export function formatSnapshotTime(d: Date | null): string {
  if (d === null) return ''
  return d.toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function toDate(v: unknown): Date | null {
  const fn = (v as { toDate?: unknown } | null)?.toDate
  return typeof fn === 'function' ? (fn.call(v) as Date) : null
}

/**
 * The Snapshots sheet's data for one project: a live list (latest N, newest first) that is
 * subscribed only while the sheet is open, and the Restore action.
 */
export function useSnapshots(projectId: string, opts: SnapshotsOptions) {
  const { user } = useAuth()
  const rows = ref<SnapshotRow[]>([])
  const loading = ref(false)
  const error = ref<string | null>(null)
  const restoring = ref<string | null>(null)
  const restoreError = ref<string | null>(null)
  let unsubscribe: Unsubscribe | null = null

  function stop() {
    unsubscribe?.()
    unsubscribe = null
  }

  function subscribe(uid: string | null) {
    stop()
    rows.value = []
    error.value = null
    if (!uid) {
      loading.value = false
      return
    }
    loading.value = true
    unsubscribe = onSnapshot(
      query(
        collection(db, `projects/${projectId}/snapshots`),
        where('ownerId', '==', uid),
        orderBy('createdAt', 'desc'),
        limit(snapshotListLimit),
      ),
      (snap) => {
        // Only the listed fields are read; the snapshot's files stay untouched.
        rows.value = snap.docs.map((d) => {
          const data = d.data()
          return {
            id: d.id,
            source: SOURCES.includes(data.source) ? (data.source as SnapshotSource) : 'generation',
            createdAt: toDate(data.createdAt),
            fileCount: Number.isInteger(data.fileCount) ? (data.fileCount as number) : 0,
            generationId: typeof data.generationId === 'string' ? data.generationId : null,
          }
        })
        loading.value = false
        error.value = null
      },
      () => {
        // Never show the raw Firestore message.
        error.value = 'Could not load the snapshots.'
        loading.value = false
      },
    )
  }

  // Listen only while the sheet is open (each document carries its files, so this is not cheap).
  watch(
    [opts.open, () => user.value?.uid ?? null],
    ([isOpen, uid]) => {
      if (isOpen) {
        restoreError.value = null
        subscribe(uid)
      } else {
        stop()
        loading.value = false
      }
    },
    { immediate: true },
  )

  onScopeDispose(stop)

  const canRestore = computed(
    () => !opts.isRunning.value && !opts.anyDirty.value && restoring.value === null,
  )
  const blockedReason = computed<string | null>(() => {
    if (opts.anyDirty.value) return 'Save or discard your changes first'
    if (opts.isRunning.value) return 'Wait for the current run to finish'
    return null
  })

  /** Restores a snapshot. True on success; on failure `restoreError` holds the reason. */
  async function restore(snapshotId: string): Promise<boolean> {
    if (!canRestore.value) {
      // A confirmed Restore must never silently do nothing. (While another restore is running
      // there is no reason to show; that one reports its own outcome.)
      if (blockedReason.value !== null) restoreError.value = blockedReason.value
      return false
    }
    restoring.value = snapshotId
    restoreError.value = null
    try {
      await apiFetch<SnapshotRestored>(
        `/v1/projects/${encodeURIComponent(projectId)}/snapshots/${encodeURIComponent(snapshotId)}/restore`,
        { method: 'POST' },
      )
      return true
    } catch (e) {
      restoreError.value =
        e instanceof ApiError ? (e.detail ?? e.title) : 'Could not restore this version. Try again.'
      return false
    } finally {
      restoring.value = null
    }
  }

  return {
    rows: readonly(rows),
    loading: readonly(loading),
    error: readonly(error),
    restoring: readonly(restoring),
    restoreError: readonly(restoreError),
    canRestore,
    blockedReason,
    restore,
  }
}
