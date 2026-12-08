import { effectScope, nextTick, ref, shallowRef } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SandboxSetup } from '@codesandbox/sandpack-client'

// lib/api imports the Firebase SDK setup; without this mock the real init runs and fails in CI,
// where there is no Firebase web config.
vi.mock('@/lib/firebase', () => ({ auth: { currentUser: null }, db: {} }))

const apiFetch = vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>()
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  apiFetch: (path: string, init?: RequestInit) => apiFetch(path, init),
}))

interface FakeClient {
  setup: SandboxSetup
  updateSandbox: ReturnType<typeof vi.fn<(setup: SandboxSetup) => void>>
  destroy: ReturnType<typeof vi.fn<() => void>>
}
const clients: FakeClient[] = []
type Load = (el: HTMLIFrameElement, setup: SandboxSetup, options?: unknown) => Promise<FakeClient>
const loadSandpackClient = vi.fn<Load>(async (_el, setup) => {
  const c: FakeClient = {
    setup,
    updateSandbox: vi.fn<(setup: SandboxSetup) => void>(),
    destroy: vi.fn<() => void>(),
  }
  clients.push(c)
  return c
})
vi.mock('@codesandbox/sandpack-client', () => ({
  loadSandpackClient: (...args: Parameters<typeof loadSandpackClient>) =>
    loadSandpackClient(...args),
}))

import { previewPassExpiryMarginMs, previewUpdateDebounceMs } from '@/config'
import { ApiError } from '@/lib/api'
import type { LocationStatus } from './useLocations'
import { usePreview } from './usePreview'

const NOW = new Date('2026-12-08T10:00:00.000Z').getTime()
const PASS_TTL_MS = 3_600_000
let passCount = 0
function passBody() {
  passCount++
  return {
    pass: `pass-${passCount}`,
    expiresAt: new Date(Date.now() + PASS_TTL_MS).toISOString(),
    locationId: 'L1',
    functions: ['contacts.search'],
  }
}

const FILES = { 'src/main.ts': 'main', 'src/App.vue': '<template>v1</template>' }

const scopes: ReturnType<typeof effectScope>[] = []
function mount(
  init: {
    files?: Record<string, string>
    passVersion?: number | null
    status?: LocationStatus | null
  } = {},
) {
  const files = ref<Record<string, string>>(init.files ?? { ...FILES })
  const passVersion = ref<number | null>(init.passVersion === undefined ? 1 : init.passVersion)
  const status = ref<LocationStatus | null>(init.status === undefined ? 'connected' : init.status)
  const iframe = shallowRef<HTMLIFrameElement | null>(document.createElement('iframe'))
  const scope = effectScope()
  scopes.push(scope)
  const api = scope.run(() =>
    usePreview({ projectId: 'p1', iframe, files, passVersion, locationStatus: status }),
  )!
  return { api, files, passVersion, status, iframe, scope }
}

/** Lets watchers run, then the debounce, then the pass request and the Sandpack start. */
async function settle(ms = previewUpdateDebounceMs) {
  await nextTick()
  await vi.advanceTimersByTimeAsync(ms)
}

function runtimeOf(c: FakeClient | SandboxSetup) {
  const setup = 'files' in c ? c : c.setup
  return setup.files['/src/lib/genesisRuntime.ts']!.code
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  apiFetch.mockReset()
  apiFetch.mockImplementation(async () => passBody())
  loadSandpackClient.mockClear()
  clients.length = 0
  passCount = 0
})
afterEach(() => {
  scopes.splice(0).forEach((s) => s.stop())
  vi.useRealTimers()
})

describe('usePreview', () => {
  it('fetches a pass and starts', async () => {
    const { api, iframe } = mount()
    expect(api.state.value).toBe('loading')
    await settle()
    expect(apiFetch).toHaveBeenCalledTimes(1)
    expect(apiFetch).toHaveBeenCalledWith('/v1/projects/p1/preview-pass', { method: 'POST' })
    expect(loadSandpackClient).toHaveBeenCalledTimes(1)
    const [el, setup, options] = loadSandpackClient.mock.calls[0]!
    expect(el).toBe(iframe.value)
    expect(options).toEqual({ showOpenInCodeSandbox: false })
    expect(setup.files['/src/App.vue']!.code).toBe(FILES['src/App.vue'])
    expect(runtimeOf(setup)).toContain('"pass-1"')
    expect(api.state.value).toBe('ready')
  })

  it('passVersion change → new pass and reload', async () => {
    const { api, files, passVersion } = mount()
    await settle()
    // A run commits files and passVersion together; two listeners deliver them separately.
    files.value = { ...FILES, 'src/App.vue': '<template>v2</template>' }
    await nextTick()
    passVersion.value = 2
    await settle()
    expect(apiFetch).toHaveBeenCalledTimes(2)
    expect(clients[0]!.destroy).toHaveBeenCalled()
    expect(clients[0]!.updateSandbox).not.toHaveBeenCalled()
    expect(clients).toHaveLength(2)
    expect(runtimeOf(clients[1]!)).toContain('"pass-2"')
    expect(clients[1]!.setup.files['/src/App.vue']!.code).toBe('<template>v2</template>')
    expect(api.state.value).toBe('ready')
  })

  it('expiry → expired state; refresh recovers', async () => {
    const { api } = mount()
    await settle()
    await vi.advanceTimersByTimeAsync(PASS_TTL_MS - previewPassExpiryMarginMs - 1)
    expect(api.state.value).toBe('ready')
    await vi.advanceTimersByTimeAsync(1)
    expect(api.state.value).toBe('expired')
    expect(clients[0]!.destroy).toHaveBeenCalled()

    // Expired stays until the user asks: a saved-file change doesn't renew the pass by itself.
    await settle()
    expect(apiFetch).toHaveBeenCalledTimes(1)

    api.refresh()
    await settle(0)
    expect(apiFetch).toHaveBeenCalledTimes(2)
    expect(runtimeOf(clients[1]!)).toContain('"pass-2"')
    expect(api.state.value).toBe('ready')
  })

  it('expiry is noticed when a background tab becomes visible again', async () => {
    const { api } = mount()
    await settle()
    // Timers in a background tab may not fire on time: move the clock without running them.
    vi.setSystemTime(Date.now() + PASS_TTL_MS)
    document.dispatchEvent(new Event('visibilitychange'))
    expect(api.state.value).toBe('expired')
  })

  it('hl-not-connected → reconnect state', async () => {
    apiFetch.mockRejectedValueOnce(
      new ApiError({
        status: 409,
        type: 'https://genesis-app-builder-989e5.web.app/problems/hl-not-connected',
        title: 'Sub-account not connected',
        detail: 'Connect it from the dashboard.',
      }),
    )
    const { api } = mount()
    await settle()
    expect(api.state.value).toBe('reconnect')
    expect(loadSandpackClient).not.toHaveBeenCalled()
  })

  it('needs_reconnect status → reconnect state without a pass call', async () => {
    const { api, status } = mount({ status: 'needs_reconnect' })
    expect(api.state.value).toBe('reconnect')
    await settle()
    expect(apiFetch).not.toHaveBeenCalled()

    // Reconnected (from the dashboard, in another tab): the preview starts.
    status.value = 'connected'
    await settle()
    expect(apiFetch).toHaveBeenCalledTimes(1)
    expect(api.state.value).toBe('ready')
  })

  it('other error → retry', async () => {
    apiFetch.mockRejectedValueOnce(
      new ApiError({ status: 500, title: 'Internal error', detail: 'Something broke.' }),
    )
    const { api } = mount()
    await settle()
    expect(api.state.value).toBe('error')
    expect(api.errorDetail.value).toBe('Something broke.')
    expect(loadSandpackClient).not.toHaveBeenCalled()

    api.retry()
    expect(api.state.value).toBe('loading')
    await settle(0)
    expect(api.state.value).toBe('ready')
    expect(api.errorDetail.value).toBeNull()
  })

  it('no files → empty state, no pass call', async () => {
    const { api, files } = mount({ files: {} })
    expect(api.state.value).toBe('empty')
    await settle()
    expect(apiFetch).not.toHaveBeenCalled()

    // The first run saves files: the preview starts.
    files.value = { ...FILES }
    await settle()
    expect(apiFetch).toHaveBeenCalledTimes(1)
    expect(api.state.value).toBe('ready')
  })

  it('saved files change → sandbox updated once after the debounce', async () => {
    const { files } = mount()
    await settle()
    files.value = { ...FILES, 'src/App.vue': 'a' }
    await nextTick()
    await vi.advanceTimersByTimeAsync(previewUpdateDebounceMs - 1)
    files.value = { ...FILES, 'src/App.vue': 'b' }
    await nextTick()
    await vi.advanceTimersByTimeAsync(previewUpdateDebounceMs - 1)
    expect(clients[0]!.updateSandbox).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(clients[0]!.updateSandbox).toHaveBeenCalledTimes(1)
    const setup = clients[0]!.updateSandbox.mock.calls[0]![0]
    expect(setup.files['/src/App.vue']!.code).toBe('b')
    // Same pass, no restart.
    expect(runtimeOf(setup)).toContain('"pass-1"')
    expect(apiFetch).toHaveBeenCalledTimes(1)
  })

  it("running generation doesn't touch the preview", async () => {
    const { api, files } = mount()
    await settle()
    // While a run streams, the saved files and passVersion don't change; at most the files
    // listener re-delivers the same content.
    files.value = { ...FILES }
    await settle(60_000)
    expect(clients[0]!.updateSandbox).not.toHaveBeenCalled()
    expect(apiFetch).toHaveBeenCalledTimes(1)
    expect(api.state.value).toBe('ready')
  })

  it('a pass that arrives after a newer request is ignored', async () => {
    let resolveFirst: (v: unknown) => void = () => {}
    apiFetch.mockImplementationOnce(() => new Promise((r) => (resolveFirst = r)))
    const { api } = mount()
    await settle()
    api.refresh() // the second request answers first
    await settle(0)
    resolveFirst(passBody())
    await settle(0)
    expect(loadSandpackClient).toHaveBeenCalledTimes(1)
    expect(runtimeOf(clients[0]!)).toContain('"pass-1"') // pass-2 went to the stale request
    expect(api.state.value).toBe('ready')
  })

  it('dispose destroys the sandbox and ignores a late pass', async () => {
    const first = mount()
    await settle()
    first.scope.stop()
    expect(clients[0]!.destroy).toHaveBeenCalled()

    let resolveLate: (v: unknown) => void = () => {}
    apiFetch.mockImplementationOnce(() => new Promise((r) => (resolveLate = r)))
    const second = mount()
    await settle()
    second.scope.stop()
    resolveLate(passBody())
    await settle(PASS_TTL_MS)
    expect(clients).toHaveLength(1)
  })
})

describe('usePreview: one shared debounce', () => {
  const V2 = { ...FILES, 'src/App.vue': '<template>v2</template>' }

  it('files then passVersion inside one debounce → one restart, no updateSandbox', async () => {
    const { api, files, passVersion } = mount()
    await settle()
    files.value = V2
    await nextTick()
    await vi.advanceTimersByTimeAsync(previewUpdateDebounceMs - 1)
    passVersion.value = 2
    await settle()
    expect(apiFetch).toHaveBeenCalledTimes(2)
    expect(loadSandpackClient).toHaveBeenCalledTimes(2)
    expect(clients[0]!.updateSandbox).not.toHaveBeenCalled()
    expect(clients[1]!.updateSandbox).not.toHaveBeenCalled()
    expect(runtimeOf(clients[1]!)).toContain('"pass-2"')
    expect(clients[1]!.setup.files['/src/App.vue']!.code).toBe('<template>v2</template>')
    expect(api.state.value).toBe('ready')
  })

  it('passVersion then files inside one debounce → one restart', async () => {
    const { api, files, passVersion } = mount()
    await settle()
    passVersion.value = 2
    await nextTick()
    await vi.advanceTimersByTimeAsync(previewUpdateDebounceMs - 1)
    files.value = V2
    await settle()
    expect(apiFetch).toHaveBeenCalledTimes(2)
    expect(loadSandpackClient).toHaveBeenCalledTimes(2)
    expect(clients[0]!.updateSandbox).not.toHaveBeenCalled()
    expect(clients[1]!.updateSandbox).not.toHaveBeenCalled()
    expect(clients[1]!.setup.files['/src/App.vue']!.code).toBe('<template>v2</template>')
    expect(api.state.value).toBe('ready')
  })

  it('files and passVersion in separate debounces → updateSandbox, then restart', async () => {
    const { api, files, passVersion } = mount()
    await settle()
    files.value = V2
    await settle()
    expect(clients[0]!.updateSandbox).toHaveBeenCalledTimes(1)
    expect(apiFetch).toHaveBeenCalledTimes(1)

    passVersion.value = 2
    await settle()
    expect(apiFetch).toHaveBeenCalledTimes(2)
    expect(loadSandpackClient).toHaveBeenCalledTimes(2)
    expect(clients[0]!.destroy).toHaveBeenCalled()
    expect(runtimeOf(clients[1]!)).toContain('"pass-2"')
    expect(clients[1]!.setup.files['/src/App.vue']!.code).toBe('<template>v2</template>')
    expect(clients[1]!.updateSandbox).not.toHaveBeenCalled()
    expect(api.state.value).toBe('ready')
  })

  it('files saved while a start is in flight → sent once after the start finishes', async () => {
    let finishLoad: () => void = () => {}
    loadSandpackClient.mockImplementationOnce(
      (_el, setup) =>
        new Promise<FakeClient>((resolve) => {
          finishLoad = () => {
            const c: FakeClient = {
              setup,
              updateSandbox: vi.fn<(setup: SandboxSetup) => void>(),
              destroy: vi.fn<() => void>(),
            }
            clients.push(c)
            resolve(c)
          }
        }),
    )
    const { api, files } = mount()
    await settle() // the pass is in, Sandpack is still starting
    expect(api.state.value).toBe('loading')

    files.value = V2
    await settle() // the debounce fires mid-start: nothing is sent yet
    expect(clients).toHaveLength(0)
    expect(apiFetch).toHaveBeenCalledTimes(1)

    finishLoad()
    await settle() // the follow-up debounce
    expect(api.state.value).toBe('ready')
    expect(clients[0]!.setup.files['/src/App.vue']!.code).toBe(FILES['src/App.vue'])
    expect(clients[0]!.updateSandbox).toHaveBeenCalledTimes(1)
    expect(clients[0]!.updateSandbox.mock.calls[0]![0].files['/src/App.vue']!.code).toBe(
      '<template>v2</template>',
    )
    expect(apiFetch).toHaveBeenCalledTimes(1)
    expect(loadSandpackClient).toHaveBeenCalledTimes(1)
  })

  it('a failed start then Refresh → recovers to ready', async () => {
    loadSandpackClient.mockRejectedValueOnce(new Error('sandbox failed'))
    const { api } = mount()
    await settle()
    expect(api.state.value).toBe('error')
    expect(api.errorDetail.value).toBe('Could not start the preview.')

    api.refresh()
    await settle(0)
    expect(api.state.value).toBe('ready')
    expect(api.errorDetail.value).toBeNull()
    expect(apiFetch).toHaveBeenCalledTimes(2)
    expect(clients).toHaveLength(1)
  })

  it('dispose clears the debounce timer and the visibilitychange listener', async () => {
    const add = vi.spyOn(document, 'addEventListener')
    const remove = vi.spyOn(document, 'removeEventListener')
    try {
      const { scope, files, passVersion } = mount()
      const listener = add.mock.calls.find((c) => c[0] === 'visibilitychange')![1]
      await settle()
      expect(apiFetch).toHaveBeenCalledTimes(1)

      // A change is waiting in the debounce when the panel goes away.
      files.value = { ...FILES, 'src/App.vue': 'late' }
      passVersion.value = 2
      await nextTick()
      scope.stop()
      expect(remove).toHaveBeenCalledWith('visibilitychange', listener)

      await vi.advanceTimersByTimeAsync(PASS_TTL_MS)
      expect(apiFetch).toHaveBeenCalledTimes(1)
      expect(loadSandpackClient).toHaveBeenCalledTimes(1)
      expect(clients[0]!.updateSandbox).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      add.mockRestore()
      remove.mockRestore()
    }
  })
})
