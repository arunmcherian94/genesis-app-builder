import { effectScope, nextTick, shallowRef } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const user = shallowRef<{ uid: string } | null>({ uid: 'u1' })
vi.mock('@/composables/useAuth', () => ({ useAuth: () => ({ user }) }))
vi.mock('@/lib/firebase', () => ({ db: {} }))
vi.mock('@/config', () => ({ chatHistoryLimit: 3 }))

interface Sub {
  q: { path: string; clauses: unknown[] }
  next: (snap: unknown) => void
}
const subs: Sub[] = []
vi.mock('firebase/firestore', () => ({
  collection: (_db: unknown, path: string) => path,
  where: (f: string, op: string, v: unknown) => ['where', f, op, v],
  orderBy: (f: string, d: string) => ['orderBy', f, d],
  limit: (n: number) => ['limit', n],
  query: (path: string, ...clauses: unknown[]) => ({ path, clauses }),
  onSnapshot: (q: Sub['q'], next: Sub['next']) => {
    subs.push({ q, next })
    return vi.fn<() => void>()
  },
}))

import { useMessages } from './useMessages'

const doc = (id: string, data: Record<string, unknown>) => ({ id, data: () => data })
const msg = (id: string, extra: Record<string, unknown> = {}) =>
  doc(id, { role: 'user', kind: 'prompt', text: id, ...extra })

const scopes: ReturnType<typeof effectScope>[] = []
function mount() {
  const scope = effectScope()
  scopes.push(scope)
  return scope.run(() => useMessages('p1'))!
}
const messagesSub = () => subs.find((s) => s.q.path.endsWith('/messages'))!
const generationsSub = () => subs.find((s) => s.q.path.endsWith('/generations'))!

afterEach(() => scopes.splice(0).forEach((s) => s.stop()))
beforeEach(() => {
  subs.length = 0
  user.value = { uid: 'u1' }
})

describe('useMessages', () => {
  it('queries with the owner filter, newest first, one extra to detect more', () => {
    mount()
    expect(messagesSub().q.clauses).toEqual([
      ['where', 'ownerId', '==', 'u1'],
      ['orderBy', 'createdAt', 'desc'],
      ['limit', 4],
    ])
    expect(generationsSub().q.clauses).toContainEqual(['limit', 3])
  })

  it('shows the latest 20, oldest first', () => {
    const api = mount()
    // Firestore sends newest first: m4 is the extra (oldest) one beyond the limit of 3.
    messagesSub().next({ docs: [msg('m1'), msg('m2'), msg('m3'), msg('m4')] })
    expect(api.messages.value.map((m) => m.id)).toEqual(['m3', 'm2', 'm1'])
  })

  it('flags when there are more', () => {
    const api = mount()
    messagesSub().next({ docs: [msg('m1'), msg('m2')] })
    expect(api.hasMore.value).toBe(false)
    messagesSub().next({ docs: [msg('m1'), msg('m2'), msg('m3'), msg('m4')] })
    expect(api.hasMore.value).toBe(true)
  })

  it('joins summary messages to their generation', async () => {
    const api = mount()
    messagesSub().next({
      docs: [msg('m2', { role: 'assistant', kind: 'summary', generationId: 'g1' }), msg('m1')],
    })
    generationsSub().next({
      docs: [doc('g1', { status: 'completed', stage: 'saving', summary: 'Done', scopes: ['a'] })],
    })
    await nextTick()
    const summary = api.messages.value.find((m) => m.id === 'm2')!
    expect(summary.generation?.summary).toBe('Done')
    expect(api.messages.value.find((m) => m.id === 'm1')!.generation).toBeNull()
    expect(api.latestGeneration.value?.id).toBe('g1')

    // A new snapshot gives a new object, so a non-deep watch sees the change.
    const before = api.latestGeneration.value
    generationsSub().next({ docs: [doc('g1', { status: 'completed', summary: 'Done' })] })
    expect(api.latestGeneration.value).not.toBe(before)
  })
})
