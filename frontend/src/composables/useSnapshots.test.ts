import { effectScope, nextTick, ref, shallowRef } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const user = shallowRef<{ uid: string } | null>({ uid: 'u1' })
vi.mock('@/composables/useAuth', () => ({ useAuth: () => ({ user }) }))
vi.mock('@/lib/firebase', () => ({ db: {} }))
vi.mock('@/config', () => ({ snapshotListLimit: 20 }))

const apiFetch = vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>()
vi.mock('@/lib/api', () => {
  class ApiError extends Error {
    status: number
    title: string
    detail?: string
    constructor(init: { status: number; title: string; detail?: string }) {
      super(init.detail ?? init.title)
      this.status = init.status
      this.title = init.title
      this.detail = init.detail
    }
  }
  return { apiFetch: (p: string, i?: RequestInit) => apiFetch(p, i), ApiError }
})

interface Sub {
  q: { path: string; clauses: unknown[] }
  next: (snap: unknown) => void
  unsub: ReturnType<typeof vi.fn<() => void>>
}
const subs: Sub[] = []
vi.mock('firebase/firestore', () => ({
  collection: (_db: unknown, path: string) => path,
  where: (f: string, op: string, v: unknown) => ['where', f, op, v],
  orderBy: (f: string, d: string) => ['orderBy', f, d],
  limit: (n: number) => ['limit', n],
  query: (path: string, ...clauses: unknown[]) => ({ path, clauses }),
  onSnapshot: (q: Sub['q'], next: Sub['next']) => {
    const unsub = vi.fn<() => void>()
    subs.push({ q, next, unsub })
    return unsub
  },
}))

import { ApiError } from '@/lib/api'
import {
  formatSnapshotTime,
  isCurrent,
  sourceLabel,
  sourceNote,
  snapshotSummary,
  summaryNeedsToggle,
  useSnapshots,
} from './useSnapshots'

const doc = (id: string, data: Record<string, unknown>) => ({ id, data: () => data })

const scopes: ReturnType<typeof effectScope>[] = []
function mount(init: { open?: boolean; running?: boolean; dirty?: boolean } = {}) {
  const open = ref(init.open ?? true)
  const isRunning = ref(init.running ?? false)
  const anyDirty = ref(init.dirty ?? false)
  const scope = effectScope()
  scopes.push(scope)
  const api = scope.run(() => useSnapshots('p1', { open, isRunning, anyDirty }))!
  return { api, open, isRunning, anyDirty }
}

afterEach(() => scopes.splice(0).forEach((s) => s.stop()))
beforeEach(() => {
  subs.length = 0
  apiFetch.mockReset()
  user.value = { uid: 'u1' }
})

describe('useSnapshots', () => {
  it('latest 20, newest first', () => {
    const { api } = mount()
    expect(subs[0]!.q.path).toBe('projects/p1/snapshots')
    expect(subs[0]!.q.clauses).toEqual([
      ['where', 'ownerId', '==', 'u1'],
      ['orderBy', 'createdAt', 'desc'],
      ['limit', 20],
    ])
    subs[0]!.next({
      docs: [
        doc('s2', { source: 'manual', fileCount: 3, files: [{ path: 'a' }] }),
        doc('s1', { source: 'generation', fileCount: 2, generationId: 'g1' }),
      ],
    })
    expect(api.rows.value.map((r) => r.id)).toEqual(['s2', 's1'])
    expect(api.rows.value[1]).toMatchObject({ fileCount: 2, generationId: 'g1' })
    expect(api.rows.value[0]).not.toHaveProperty('files')
  })

  it('labels and current marker', () => {
    expect(sourceLabel('generation')).toBe('Generation')
    expect(sourceLabel('manual')).toBe('Manual')
    expect(sourceLabel('restore')).toBe('Restore')
    expect(sourceNote('generation')).toBeNull()
    expect(sourceNote('manual')).toContain('hand edits')
    expect(sourceNote('restore')).toContain('restored')
    expect(isCurrent({ id: 's2' }, 's2', false)).toBe(true)
    expect(isCurrent({ id: 's1' }, 's2', false)).toBe(false)
    expect(isCurrent({ id: 's1' }, null, false)).toBe(false)
    // Hand edits saved since the latest snapshot: no snapshot row is current.
    expect(isCurrent({ id: 's2' }, 's2', true)).toBe(false)
    expect(snapshotSummary('\n  Built a dashboard.\nMore detail ')).toBe('Built a dashboard.\nMore detail')
    expect(snapshotSummary('  ')).toBeNull()
    expect(snapshotSummary(null)).toBeNull()
    expect(summaryNeedsToggle('Short one.')).toBe(false)
    expect(summaryNeedsToggle('x'.repeat(111))).toBe(true)
    expect(summaryNeedsToggle('Two\nparagraphs')).toBe(true)
    expect(formatSnapshotTime(null)).toBe('')
  })

  it('listener stops when the sheet closes', async () => {
    const { open } = mount({ open: false })
    expect(subs).toHaveLength(0)
    open.value = true
    await nextTick()
    expect(subs).toHaveLength(1)
    open.value = false
    await nextTick()
    expect(subs[0]!.unsub).toHaveBeenCalledOnce()
    open.value = true
    await nextTick()
    expect(subs).toHaveLength(2)
  })

  it('restore posts and reports success', async () => {
    apiFetch.mockResolvedValue({ snapshotId: 'n1' })
    const { api } = mount()
    expect(await api.restore('s1')).toBe(true)
    expect(apiFetch).toHaveBeenCalledWith('/v1/projects/p1/snapshots/s1/restore', {
      method: 'POST',
    })
    expect(api.restoring.value).toBeNull()
    expect(api.restoreError.value).toBeNull()
  })

  it('blocked while running or dirty', async () => {
    const { api, isRunning, anyDirty } = mount()
    expect(api.canRestore.value).toBe(true)
    expect(api.blockedReason.value).toBeNull()
    anyDirty.value = true
    expect(api.canRestore.value).toBe(false)
    expect(api.blockedReason.value).toBe('Save or discard your changes first')
    expect(await api.restore('s1')).toBe(false)
    anyDirty.value = false
    isRunning.value = true
    expect(api.canRestore.value).toBe(false)
    expect(api.blockedReason.value).toMatch(/run/)
    expect(await api.restore('s1')).toBe(false)
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it('confirm while blocked shows the reason', async () => {
    const { api, anyDirty, isRunning } = mount({ dirty: true })
    expect(await api.restore('s1')).toBe(false)
    expect(api.restoreError.value).toBe('Save or discard your changes first')
    anyDirty.value = false
    isRunning.value = true
    expect(await api.restore('s1')).toBe(false)
    expect(api.restoreError.value).toBe('Wait for the current run to finish')
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it('failure keeps the sheet with the detail', async () => {
    apiFetch.mockRejectedValue(
      new ApiError({ status: 409, title: 'Conflict', detail: 'A run is in progress.' }),
    )
    const { api, open } = mount()
    expect(await api.restore('s1')).toBe(false)
    expect(api.restoreError.value).toBe('A run is in progress.')
    expect(open.value).toBe(true)
    apiFetch.mockRejectedValue(new Error('offline'))
    expect(await api.restore('s1')).toBe(false)
    expect(api.restoreError.value).toMatch(/Could not restore/)
  })
})
