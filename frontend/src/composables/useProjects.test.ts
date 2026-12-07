import { effectScope, nextTick, shallowRef } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const user = shallowRef<{ uid: string } | null>({ uid: 'u1' })
vi.mock('@/composables/useAuth', () => ({ useAuth: () => ({ user }) }))
vi.mock('@/lib/firebase', () => ({ db: {} }))

interface Sub {
  q: { path: string; clauses: unknown[] }
  next: (snap: unknown) => void
  fail: (e: unknown) => void
  unsub: ReturnType<typeof vi.fn<() => void>>
}
const subs: Sub[] = []
vi.mock('firebase/firestore', () => ({
  collection: (_db: unknown, path: string) => path,
  where: (field: string, op: string, value: unknown) => ['where', field, op, value],
  orderBy: (field: string, dir: string) => ['orderBy', field, dir],
  query: (path: string, ...clauses: unknown[]) => ({ path, clauses }),
  onSnapshot: (q: Sub['q'], next: Sub['next'], fail: Sub['fail']) => {
    const unsub = vi.fn<() => void>()
    subs.push({ q, next, fail, unsub })
    return unsub
  },
}))

import { useProjects } from './useProjects'

const doc = (id: string, data: Record<string, unknown>) => ({ id, data: () => data })

const scopes: ReturnType<typeof effectScope>[] = []
function mount() {
  const scope = effectScope()
  scopes.push(scope)
  const api = scope.run(() => useProjects())!
  return { scope, api }
}

afterEach(() => {
  scopes.splice(0).forEach((s) => s.stop())
})

beforeEach(() => {
  subs.length = 0
  user.value = { uid: 'u1' }
})

describe('useProjects', () => {
  it('subscribes with the exact owner and not-deleted filters, newest first', () => {
    const { api } = mount()
    expect(subs[0]!.q.path).toBe('projects')
    expect(subs[0]!.q.clauses).toEqual([
      ['where', 'ownerId', '==', 'u1'],
      ['where', 'deletedAt', '==', null],
      ['orderBy', 'createdAt', 'desc'],
    ])
    expect(api.loading.value).toBe(true)
  })

  it('maps docs in the order Firestore returns them', async () => {
    const { api } = mount()
    subs[0]!.next({
      docs: [
        doc('p2', {
          name: 'Two',
          description: 'second',
          locationId: 'L1',
          createdAt: { toDate: () => new Date(9) },
        }),
        doc('p1', { name: 'One', locationId: 'L2' }),
      ],
    })
    await nextTick()
    expect(api.loading.value).toBe(false)
    expect(api.projects.value).toEqual([
      { id: 'p2', name: 'Two', description: 'second', locationId: 'L1', createdAt: new Date(9) },
      { id: 'p1', name: 'One', description: '', locationId: 'L2', createdAt: null },
    ])
  })

  it('clears and unsubscribes on sign-out, re-subscribes on a new user', async () => {
    const { api } = mount()
    subs[0]!.next({ docs: [doc('p1', { name: 'One', locationId: 'L' })] })
    user.value = { uid: 'u2' }
    await nextTick()
    expect(subs[0]!.unsub).toHaveBeenCalledOnce()
    expect(subs[1]!.q.clauses[0]).toEqual(['where', 'ownerId', '==', 'u2'])
    expect(api.projects.value).toEqual([])
    user.value = null
    await nextTick()
    expect(subs[1]!.unsub).toHaveBeenCalledOnce()
    expect(subs).toHaveLength(2)
    expect(api.loading.value).toBe(false)
  })

  it('unsubscribes when the scope is disposed', () => {
    const { scope } = mount()
    scope.stop()
    expect(subs[0]!.unsub).toHaveBeenCalledOnce()
  })

  it('sets a friendly error, then retry listens again', () => {
    const { api } = mount()
    subs[0]!.fail(new Error('permission-denied: raw text'))
    expect(api.error.value).toBe('Could not load your projects.')
    expect(api.loading.value).toBe(false)
    api.retry()
    expect(subs).toHaveLength(2)
    expect(api.error.value).toBeNull()
    expect(api.loading.value).toBe(true)
  })
})
