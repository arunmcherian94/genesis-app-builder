import { effectScope, nextTick, ref, shallowRef } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const user = shallowRef<{ uid: string } | null>({ uid: 'u1' })
vi.mock('@/composables/useAuth', () => ({ useAuth: () => ({ user }) }))
vi.mock('@/lib/firebase', () => ({ db: {} }))

const apiFetch = vi.fn<(...a: unknown[]) => unknown>()
vi.mock('@/lib/api', () => {
  class ApiError extends Error {
    detail?: string
    title: string
    constructor(init: { title: string; detail?: string }) {
      super(init.detail ?? init.title)
      this.title = init.title
      this.detail = init.detail
    }
  }
  return { apiFetch: (...a: unknown[]) => apiFetch(...a), ApiError }
})

interface Sub {
  q: { path: string; clauses: unknown[] }
  next: (snap: unknown) => void
}
const subs: Sub[] = []
vi.mock('firebase/firestore', () => ({
  collection: (_db: unknown, path: string) => path,
  where: (f: string, op: string, v: unknown) => ['where', f, op, v],
  query: (path: string, ...clauses: unknown[]) => ({ path, clauses }),
  onSnapshot: (q: Sub['q'], next: Sub['next']) => {
    subs.push({ q, next })
    return vi.fn<() => void>()
  },
}))

import { ApiError } from '@/lib/api'
import { reactive } from 'vue'
import { useWorkspaceFiles } from './useWorkspaceFiles'

const file = (path: string, content: string) => ({
  id: 'enc-' + path,
  data: () => ({ path, content }),
})
const send = (files: [string, string][]) =>
  subs[0]!.next({ docs: files.map(([p, c]) => file(p, c)) })

const scopes: ReturnType<typeof effectScope>[] = []
function mount(buffers: Map<string, string> = reactive(new Map()), running = false) {
  const isRunning = ref(running)
  const scope = effectScope()
  scopes.push(scope)
  const api = scope.run(() => useWorkspaceFiles('p1', { isRunning, streamBuffers: buffers }))!
  return { api, isRunning, buffers }
}

afterEach(() => scopes.splice(0).forEach((s) => s.stop()))
beforeEach(() => {
  subs.length = 0
  apiFetch.mockReset()
  user.value = { uid: 'u1' }
})

describe('useWorkspaceFiles', () => {
  it('lists by the path field and opens src/App.vue first', () => {
    const { api } = mount()
    expect(subs[0]!.q.clauses).toEqual([['where', 'ownerId', '==', 'u1']])
    send([
      ['src/main.ts', 'm'],
      ['src/App.vue', 'a'],
    ])
    expect(api.paths.value).toEqual(['src/App.vue', 'src/main.ts'])
    expect(api.activeTab.value).toBe('src/App.vue')
    expect(api.openTabs.value).toEqual(['src/App.vue'])
  })

  it('edit marks dirty, save clears it', async () => {
    const { api } = mount()
    send([['src/App.vue', 'old']])
    api.setDraft('src/App.vue', 'new')
    expect(api.isDirty('src/App.vue')).toBe(true)
    expect(api.displayed('src/App.vue')).toBe('new')
    apiFetch.mockResolvedValue({})
    expect(await api.save('src/App.vue')).toBe(true)
    expect(apiFetch).toHaveBeenCalledWith('/v1/projects/p1/files', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'src/App.vue', content: 'new' }),
    })
    expect(api.isDirty('src/App.vue')).toBe(false)
    expect(api.anyDirty.value).toBe(false)
    expect(api.displayed('src/App.vue')).toBe('new')
  })

  it('failed save keeps the edit', async () => {
    const { api } = mount()
    send([['src/App.vue', 'old']])
    api.setDraft('src/App.vue', 'new')
    apiFetch.mockRejectedValue(new ApiError({ title: 'Conflict', detail: 'Too large' } as never))
    expect(await api.save('src/App.vue')).toBe(false)
    expect(api.isDirty('src/App.vue')).toBe(true)
    expect(api.displayed('src/App.vue')).toBe('new')
    expect(api.saveError('src/App.vue')).toBe('Too large')
    expect(api.saving('src/App.vue')).toBe(false)
  })

  it("remote update doesn't replace a dirty buffer", () => {
    const { api } = mount()
    send([['src/App.vue', 'old']])
    api.setDraft('src/App.vue', 'mine')
    send([['src/App.vue', 'theirs']])
    expect(api.displayed('src/App.vue')).toBe('mine')
    expect(api.isDirty('src/App.vue')).toBe(true)
    // An update that equals the draft means it landed: the draft is dropped.
    send([['src/App.vue', 'mine']])
    expect(api.isDirty('src/App.vue')).toBe(false)
    expect(api.displayed('src/App.vue')).toBe('mine')
  })

  it('server-owned file is read-only', () => {
    const { api, isRunning } = mount()
    send([
      ['src/lib/highlevel.ts', 'x'],
      ['src/App.vue', 'a'],
    ])
    expect(api.isReadOnly('src/lib/highlevel.ts')).toBe(true)
    api.setDraft('src/lib/highlevel.ts', 'y')
    expect(api.isDirty('src/lib/highlevel.ts')).toBe(false)
    expect(api.isReadOnly('src/App.vue')).toBe(false)
    isRunning.value = true
    expect(api.isReadOnly('src/App.vue')).toBe(true)
    expect(api.isReadOnly('src/unsaved-yet.vue')).toBe(true)
  })

  it('send blocked while dirty', () => {
    const { api } = mount()
    send([['src/App.vue', 'old']])
    expect(api.anyDirty.value).toBe(false)
    api.setDraft('src/App.vue', 'edit')
    expect(api.anyDirty.value).toBe(true)
    expect(api.dirtyPaths.value).toEqual(['src/App.vue'])
    api.discard('src/App.vue')
    expect(api.anyDirty.value).toBe(false)
  })

  it('shows the stream buffer while present and lists new streamed paths', async () => {
    const { api, buffers } = mount()
    send([['src/App.vue', 'old']])
    buffers.set('src/App.vue', 'streaming…')
    buffers.set('src/New.vue', 'n')
    await nextTick()
    expect(api.displayed('src/App.vue')).toBe('streaming…')
    expect(api.isStreaming('src/App.vue')).toBe(true)
    expect(api.paths.value).toEqual(['src/App.vue', 'src/New.vue'])
    buffers.delete('src/App.vue')
    expect(api.displayed('src/App.vue')).toBe('old')
  })

  it("done before the snapshot keeps the new file's tab", async () => {
    const { api, buffers } = mount()
    send([['src/App.vue', 'a']])
    buffers.set('src/New.vue', 'n')
    api.openTab('src/New.vue')
    await nextTick()
    // A snapshot during the run keeps the tab: the file is still being streamed.
    send([['src/App.vue', 'a']])
    expect(api.openTabs.value).toEqual(['src/App.vue', 'src/New.vue'])
    // `done` (which added it) lands first: the buffers are gone, the snapshot is not here yet.
    buffers.clear()
    api.reconcileTabs(['src/New.vue'])
    expect(api.openTabs.value).toEqual(['src/App.vue', 'src/New.vue'])
    expect(api.activeTab.value).toBe('src/New.vue')
    send([
      ['src/App.vue', 'a'],
      ['src/New.vue', 'n'],
    ])
    expect(api.openTabs.value).toEqual(['src/App.vue', 'src/New.vue'])
  })

  it('a streamed file that failed validation closes when its snapshot arrives without it', async () => {
    const { api, buffers } = mount()
    send([['src/App.vue', 'a']])
    buffers.set('src/Bad.vue', 'oops')
    api.openTab('src/Bad.vue')
    await nextTick()
    buffers.clear()
    api.reconcileTabs(['src/Bad.vue']) // listed by the run, but not written
    expect(api.openTabs.value).toEqual(['src/App.vue', 'src/Bad.vue'])
    send([['src/App.vue', 'a2']])
    expect(api.openTabs.value).toEqual(['src/App.vue'])
    expect(api.activeTab.value).toBe('src/App.vue')
  })

  it('refused run closes streamed tabs right away', async () => {
    const { api, buffers } = mount()
    send([['src/App.vue', 'a']])
    buffers.set('src/New.vue', 'n')
    api.openTab('src/New.vue')
    await nextTick()
    buffers.clear()
    await nextTick()
    // Emptied buffers alone close nothing; the end-of-run reconcile does.
    expect(api.openTabs.value).toEqual(['src/App.vue', 'src/New.vue'])
    api.reconcileTabs([])
    expect(api.openTabs.value).toEqual(['src/App.vue'])
    expect(api.activeTab.value).toBe('src/App.vue')
  })

  it('a file deleted by a generation closes its tab; a drafted one stays', () => {
    const { api } = mount()
    send([
      ['src/A.vue', 'a'],
      ['src/App.vue', 'x'],
      ['src/B.vue', 'b'],
      ['src/C.vue', 'c'],
    ])
    api.openTab('src/A.vue')
    api.openTab('src/B.vue')
    api.openTab('src/C.vue')
    api.openTab('src/B.vue')
    api.setDraft('src/C.vue', 'mine')
    expect(api.openTabs.value).toEqual(['src/App.vue', 'src/A.vue', 'src/B.vue', 'src/C.vue'])
    send([['src/App.vue', 'x']])
    // B (active) and A are gone; C keeps its draft. The active tab moves to the neighbour.
    expect(api.openTabs.value).toEqual(['src/App.vue', 'src/C.vue'])
    expect(api.activeTab.value).toBe('src/C.vue')
    expect(api.displayed('src/C.vue')).toBe('mine')
  })
})
