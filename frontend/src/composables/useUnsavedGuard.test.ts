import { effectScope, nextTick, ref } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'

let leaveGuard: (() => boolean) | null = null
vi.mock('vue-router', () => ({
  onBeforeRouteLeave: (fn: () => boolean) => {
    leaveGuard = fn
  },
}))

import { useUnsavedGuard } from './useUnsavedGuard'

afterEach(() => {
  leaveGuard = null
})

function fireUnload(): BeforeUnloadEvent {
  const e = new Event('beforeunload', { cancelable: true }) as BeforeUnloadEvent
  window.dispatchEvent(e)
  return e
}

describe('useUnsavedGuard', () => {
  it('warns on unload and route leave only when dirty', async () => {
    const dirty = ref(false)
    const confirmLeave = vi.fn<(m: string) => boolean>(() => false)
    const scope = effectScope()
    scope.run(() => useUnsavedGuard(dirty, confirmLeave))

    expect(fireUnload().defaultPrevented).toBe(false)
    expect(leaveGuard!()).toBe(true)
    expect(confirmLeave).not.toHaveBeenCalled()

    dirty.value = true
    await nextTick()
    expect(fireUnload().defaultPrevented).toBe(true)
    expect(leaveGuard!()).toBe(false) // user declined
    expect(confirmLeave).toHaveBeenCalledWith('You have unsaved changes. Leave anyway?')

    dirty.value = false
    await nextTick()
    expect(fireUnload().defaultPrevented).toBe(false)

    dirty.value = true
    await nextTick()
    scope.stop()
    expect(fireUnload().defaultPrevented).toBe(false) // removed on dispose
  })
})
