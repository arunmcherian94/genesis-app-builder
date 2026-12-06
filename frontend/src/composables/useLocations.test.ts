import { effectScope, nextTick, shallowRef } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const user = shallowRef<{ uid: string } | null>({ uid: 'u1' })
vi.mock('@/composables/useAuth', () => ({ useAuth: () => ({ user }) }))
vi.mock('@/lib/firebase', () => ({ db: {} }))

interface Sub {
  path: string
  next: (snap: unknown) => void
  fail: (e: unknown) => void
  unsub: ReturnType<typeof vi.fn<() => void>>
}
const subs: Sub[] = []
vi.mock('firebase/firestore', () => ({
  collection: (_db: unknown, ...segs: string[]) => segs.join('/'),
  onSnapshot: (path: string, next: Sub['next'], fail: Sub['fail']) => {
    const unsub = vi.fn<() => void>()
    subs.push({ path, next, fail, unsub })
    return unsub
  },
}))

import { useLocations } from './useLocations'

const doc = (id: string, data: Record<string, unknown>) => ({ id, data: () => data })

const scopes: ReturnType<typeof effectScope>[] = []
function mount() {
  const scope = effectScope()
  scopes.push(scope)
  const api = scope.run(() => useLocations())!
  return { scope, api }
}

afterEach(() => {
  scopes.splice(0).forEach((s) => s.stop())
})

beforeEach(() => {
  subs.length = 0
  user.value = { uid: 'u1' }
})

describe('useLocations', () => {
  it('listens on the user locations path and maps docs, sorted by name', async () => {
    const { api } = mount()
    expect(subs[0]?.path).toBe('users/u1/locations')
    expect(api.loading.value).toBe(true)
    subs[0]!.next({
      docs: [
        doc('b', {
          locationName: 'Zed',
          status: 'connected',
          connectedAt: { toDate: () => new Date(5) },
        }),
        doc('x1', { locationName: null, status: 'weird' }),
        doc('c', { locationName: 'Alpha', status: 'needs_reconnect' }),
      ],
    })
    await nextTick()
    expect(api.loading.value).toBe(false)
    expect(api.locations.value.map((l) => [l.locationId, l.locationName, l.status])).toEqual([
      ['c', 'Alpha', 'needs_reconnect'],
      ['x1', null, 'needs_reconnect'], // unknown status -> needs reconnect; sorted by id
      ['b', 'Zed', 'connected'],
    ])
    expect(api.locations.value[2]!.connectedAt).toEqual(new Date(5))
    expect(api.locations.value[1]!.connectedAt).toBeNull()
  })

  it('unsubscribes on scope dispose', () => {
    const { scope } = mount()
    scope.stop()
    expect(subs[0]!.unsub).toHaveBeenCalledOnce()
  })

  it('re-subscribes when the user changes and unsubscribes on sign-out', async () => {
    const { api } = mount()
    subs[0]!.next({ docs: [doc('a', { locationName: 'A', status: 'connected' })] })
    user.value = { uid: 'u2' }
    await nextTick()
    expect(subs[0]!.unsub).toHaveBeenCalledOnce()
    expect(subs[1]!.path).toBe('users/u2/locations')
    expect(api.locations.value).toEqual([])
    user.value = null
    await nextTick()
    expect(subs[1]!.unsub).toHaveBeenCalledOnce()
    expect(subs).toHaveLength(2)
    expect(api.loading.value).toBe(false)
  })

  it('sets a friendly error when the listener fails', () => {
    const { api } = mount()
    subs[0]!.fail(new Error('permission-denied: raw text'))
    expect(api.error.value as string).toMatch(/Could not load/)
    expect(api.error.value).not.toMatch(/permission/)
    expect(api.loading.value).toBe(false)
  })

  it('retry listens again after a failure', () => {
    const { api } = mount()
    subs[0]!.fail(new Error('unavailable'))
    api.retry()
    expect(subs).toHaveLength(2)
    expect(subs[1]!.path).toBe('users/u1/locations')
    expect(api.error.value).toBeNull()
    expect(api.loading.value).toBe(true)
  })
})
