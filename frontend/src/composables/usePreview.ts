import { onScopeDispose, readonly, ref, toValue, watch, type MaybeRefOrGetter, type Ref } from 'vue'
import { loadSandpackClient, type SandpackClient } from '@codesandbox/sandpack-client'
import { buildPreviewSetup } from '@/components/workspace/previewFiles'
import type { LocationStatus } from '@/composables/useLocations'
import { apiBaseUrl, previewPassExpiryMarginMs, previewUpdateDebounceMs } from '@/config'
import type { components } from '@/generated/api'
import { apiFetch, ApiError } from '@/lib/api'

type PreviewPass = components['schemas']['PreviewPass']

/**
 * What the preview panel shows:
 * - `empty`: the project has no files yet ("Your app appears here after the first run").
 * - `reconnect`: the sub-account must be connected again; no preview.
 * - `loading`: getting a pass and starting Sandpack.
 * - `ready`: Sandpack runs the app (its own screen shows compile and runtime errors).
 * - `expired`: the pass ran out; Refresh gets a new one.
 * - `error`: the pass request failed; `errorDetail` says why, Retry tries again.
 */
export type PreviewState = 'empty' | 'reconnect' | 'loading' | 'ready' | 'expired' | 'error'

export interface PreviewOptions {
  projectId: string
  /**
   * The iframe Sandpack runs in. Keep it in the DOM in every state and show it only when `ready`
   * (v-show, not v-if): a stopped sandbox leaves its last page in the iframe.
   */
  iframe: Ref<HTMLIFrameElement | null>
  /** The project's saved files, path → content (from the files listener; never drafts or streamed text). */
  files: MaybeRefOrGetter<Readonly<Record<string, string>>>
  /** The project's `passVersion`; null while the project is still loading. */
  passVersion: MaybeRefOrGetter<number | null>
  /** The project's sub-account status; null while unknown (the pass request then decides). */
  locationStatus: MaybeRefOrGetter<LocationStatus | null>
  /** True while the files listener hasn't delivered yet (so "no files" isn't shown too early). */
  filesLoading?: MaybeRefOrGetter<boolean>
}

const NOT_CONNECTED_TYPE = 'hl-not-connected'

/** Problem types are URIs ending in the kind (`…/problems/hl-not-connected`). */
function isNotConnected(e: unknown): boolean {
  if (!(e instanceof ApiError) || e.status !== 409 || !e.type) return false
  return e.type === NOT_CONNECTED_TYPE || e.type.endsWith(`/${NOT_CONNECTED_TYPE}`)
}

function sameFiles(a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>) {
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((k) => b[k] === a[k])
}

function toList(files: Readonly<Record<string, string>>) {
  return Object.entries(files).map(([path, content]) => ({ path, content }))
}

/**
 * The preview of one project: gets a preview pass, runs the saved files in Sandpack, keeps the
 * preview in step with the files and the pass version, and notices when the pass expires.
 *
 * Every change to the saved files or to `passVersion` goes through one debounce, so a run or a
 * restore (which changes both in one commit, delivered by two listeners) applies once. The apply
 * either restarts Sandpack with a new pass (the pass version moved: the old pass is now rejected
 * by the gateway) or sends the new files to the running sandbox.
 */
export function usePreview(opts: PreviewOptions) {
  const state = ref<PreviewState>('loading')
  const errorDetail = ref<string | null>(null)

  let client: SandpackClient | null = null
  let pass: PreviewPass | null = null
  /** passVersion of the latest pass request (in flight or done); null = no pass asked for. */
  let requestedPassVersion: number | null = null
  /** The files the running sandbox holds. */
  let appliedFiles: Readonly<Record<string, string>> = {}
  /** True while a pass request or a Sandpack start is in flight. */
  let starting = false
  /**
   * Bumped whenever earlier async work must be ignored (a newer start, a teardown, dispose).
   * Each start remembers the value it began with and drops its result if it has changed.
   */
  let epoch = 0
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let expiryTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false

  const files = () => toValue(opts.files)

  /** A state that needs no sandbox at all, or null when the preview can run. */
  function blockedState(): 'empty' | 'reconnect' | null {
    if (toValue(opts.locationStatus) === 'needs_reconnect') return 'reconnect'
    if (toValue(opts.filesLoading) !== true && Object.keys(files()).length === 0) return 'empty'
    return null
  }

  /** The project, the files or the iframe aren't there yet: wait (watched below). */
  function notReady(): boolean {
    return (
      toValue(opts.passVersion) === null ||
      toValue(opts.filesLoading) === true ||
      opts.iframe.value === null
    )
  }

  function clearExpiry() {
    if (expiryTimer !== null) clearTimeout(expiryTimer)
    expiryTimer = null
  }

  function clearDebounce() {
    if (debounceTimer !== null) clearTimeout(debounceTimer)
    debounceTimer = null
  }

  /** Stops the sandbox and forgets the pass; any start still in flight is ignored from now on. */
  function teardown() {
    epoch++
    starting = false
    clearExpiry()
    client?.destroy()
    client = null
    pass = null
    requestedPassVersion = null
    appliedFiles = {}
  }

  function expiryDeadline(p: PreviewPass): number {
    return Date.parse(p.expiresAt) - previewPassExpiryMarginMs
  }

  /** Replaces the preview with "session expired" once the pass (minus the margin) has run out. */
  function checkExpiry() {
    if (!pass) return
    const deadline = expiryDeadline(pass)
    if (Number.isNaN(deadline)) return // an unreadable date: never expire on our side
    if (Date.now() >= deadline) {
      teardown()
      state.value = 'expired'
      return
    }
    clearExpiry()
    expiryTimer = setTimeout(checkExpiry, deadline - Date.now())
  }

  // Background tabs slow their timers down, so look again when the tab comes back.
  function onVisibility() {
    if (document.visibilityState === 'visible') checkExpiry()
  }
  document.addEventListener('visibilitychange', onVisibility)

  /** Gets a new pass and (re)starts Sandpack with the newest saved files. */
  async function start() {
    teardown()
    const myEpoch = epoch
    starting = true
    requestedPassVersion = toValue(opts.passVersion)
    state.value = 'loading'
    errorDetail.value = null
    try {
      const p = await apiFetch<PreviewPass>(
        `/v1/projects/${encodeURIComponent(opts.projectId)}/preview-pass`,
        { method: 'POST' },
      )
      if (myEpoch !== epoch || disposed) return // a newer start, a teardown or dispose won
      const el = opts.iframe.value
      if (!el) {
        // The panel isn't mounted: try again when the iframe appears (watched below).
        starting = false
        requestedPassVersion = null
        return
      }
      const filesNow = files()
      const c = await loadSandpackClient(el, buildPreviewSetup(toList(filesNow), p, apiBaseUrl), {
        showOpenInCodeSandbox: false,
      })
      if (myEpoch !== epoch || disposed) {
        c.destroy()
        return
      }
      client = c
      pass = p
      appliedFiles = filesNow
      starting = false
      state.value = 'ready'
      checkExpiry()
      // Files saved while Sandpack was starting: send them now.
      if (state.value === 'ready' && !sameFiles(files(), appliedFiles)) schedule()
    } catch (e) {
      if (myEpoch !== epoch || disposed) return
      starting = false
      requestedPassVersion = null
      if (isNotConnected(e)) {
        state.value = 'reconnect'
      } else {
        state.value = 'error'
        errorDetail.value =
          e instanceof ApiError ? (e.detail ?? e.title) : 'Could not start the preview.'
      }
    }
  }

  /** Brings the preview in step with the current inputs (runs after the debounce). */
  function apply() {
    debounceTimer = null
    if (disposed) return
    const blocked = blockedState()
    if (blocked) {
      teardown()
      state.value = blocked
      return
    }
    if (notReady()) return
    // Expired and error wait for the user's Refresh / Retry; no silent renewal.
    if (state.value === 'expired' || state.value === 'error') return
    const pv = toValue(opts.passVersion)
    if (pv !== requestedPassVersion) {
      void start()
      return
    }
    // The start in flight sends the newest files when it finishes.
    if (starting) return
    if (!client || !pass) {
      void start()
      return
    }
    const current = files()
    if (sameFiles(current, appliedFiles)) return // e.g. a listener echo with the same content
    client.updateSandbox(buildPreviewSetup(toList(current), pass, apiBaseUrl))
    appliedFiles = current
  }

  function schedule() {
    clearDebounce()
    debounceTimer = setTimeout(apply, previewUpdateDebounceMs)
  }

  /** Any change to the inputs: "no files" and "reconnect" show at once, the rest is debounced. */
  function onInputsChanged() {
    if (blockedState()) {
      clearDebounce()
      apply()
      return
    }
    if (notReady()) {
      // Something went away (e.g. the iframe was unmounted): the old sandbox is no use any more.
      clearDebounce()
      if (client || starting) teardown()
      if (state.value !== 'expired' && state.value !== 'error') state.value = 'loading'
      return
    }
    if (state.value === 'empty' || state.value === 'reconnect') state.value = 'loading'
    schedule()
  }

  // Saved files are compared by content (deep); the other inputs by value.
  watch(files, onInputsChanged, { deep: true })
  watch(
    [
      () => toValue(opts.passVersion),
      () => toValue(opts.locationStatus),
      () => toValue(opts.filesLoading),
      opts.iframe,
    ],
    onInputsChanged,
  )
  onInputsChanged()

  /** Refresh (after expiry, or any time) and Retry (after an error): a new pass and a restart. */
  function refresh() {
    clearDebounce()
    const blocked = blockedState()
    if (blocked) {
      teardown()
      state.value = blocked
      return
    }
    if (notReady()) {
      // Starts by itself once the project, the files and the iframe are there.
      teardown()
      state.value = 'loading'
      return
    }
    void start()
  }

  onScopeDispose(() => {
    disposed = true
    clearDebounce()
    teardown()
    document.removeEventListener('visibilitychange', onVisibility)
  })

  return {
    state: readonly(state),
    errorDetail: readonly(errorDetail),
    refresh,
    retry: refresh,
  }
}
