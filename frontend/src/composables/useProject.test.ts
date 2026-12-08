import { effectScope, shallowRef } from 'vue'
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
  doc: (_db: unknown, ...segs: string[]) => segs.join('/'),
  onSnapshot: (path: string, next: Sub['next'], fail: Sub['fail']) => {
    const unsub = vi.fn<() => void>()
    subs.push({ path, next, fail, unsub })
    return unsub
  },
}))

import { useProject } from './useProject'

const snap = (data: Record<string, unknown> | undefined) => ({
  id: 'p1',
  exists: () => data !== undefined,
  data: () => data,
})

const scopes: ReturnType<typeof effectScope>[] = []
function mount() {
  const scope = effectScope()
  scopes.push(scope)
  return scope.run(() => useProject('p1'))!
}

afterEach(() => scopes.splice(0).forEach((s) => s.stop()))
beforeEach(() => {
  subs.length = 0
  user.value = { uid: 'u1' }
})

describe('useProject', () => {
  it('loads the project', () => {
    const api = mount()
    expect(subs[0]!.path).toBe('projects/p1')
    subs[0]!.next(
      snap({
        name: 'Dash',
        locationId: 'L1',
        deletedAt: null,
        passVersion: 3,
        latestSnapshotId: 's9',
        hasUnsnapshottedEdits: true,
      }),
    )
    expect(api.project.value).toEqual({
      id: 'p1',
      name: 'Dash',
      locationId: 'L1',
      passVersion: 3,
      latestSnapshotId: 's9',
      hasUnsnapshottedEdits: true,
    })
    expect(api.loading.value).toBe(false)
    expect(api.notFound.value).toBe(false)
  })

  it('missing passVersion, latestSnapshotId and hasUnsnapshottedEdits fall back to 0, null and false', () => {
    const api = mount()
    subs[0]!.next(snap({ name: 'Dash', locationId: 'L1', deletedAt: null, passVersion: 'x' }))
    expect(api.project.value?.passVersion).toBe(0)
    expect(api.project.value?.latestSnapshotId).toBeNull()
    expect(api.project.value?.hasUnsnapshottedEdits).toBe(false)
  })

  it('missing project → not found', () => {
    const api = mount()
    subs[0]!.next(snap(undefined))
    expect(api.notFound.value).toBe(true)
    expect(api.project.value).toBeNull()
  })

  it('a deleted project is not found', () => {
    const api = mount()
    subs[0]!.next(snap({ name: 'x', deletedAt: { toDate: () => new Date() } }))
    expect(api.notFound.value).toBe(true)
  })

  it('permission-denied is not found; other errors are a retryable error', () => {
    const api = mount()
    subs[0]!.fail({ code: 'permission-denied', message: 'raw' })
    expect(api.notFound.value).toBe(true)
    expect(api.error.value).toBeNull()

    api.retry()
    expect(subs[0]!.unsub).toHaveBeenCalled()
    subs[1]!.fail({ code: 'unavailable', message: 'raw detail' })
    expect(api.notFound.value).toBe(false)
    expect(api.error.value).toBe('Could not load this project.')
  })

  it('stops listening on dispose', () => {
    mount()
    scopes[0]!.stop()
    expect(subs[0]!.unsub).toHaveBeenCalled()
  })
})
