import {
  computed,
  onScopeDispose,
  readonly,
  ref,
  shallowReactive,
  shallowRef,
  watch,
  type Ref,
} from 'vue'
import type { components } from '@/generated/api'
import { generationRecordGraceMs } from '@/config'
import type { ApiError } from '@/lib/api'
import {
  startGenerationStream,
  type GenerationStreamEnd,
  type GenerationStreamEvent,
} from '@/composables/useGenerationStream'

type Schemas = components['schemas']
export type StageName = Schemas['GenerationStageName']

export type GenerationRecordStatus =
  | 'generating'
  | 'validating'
  | 'repairing'
  | 'saving'
  | 'completed'
  | 'partial'
  | 'failed'
  | 'refused'

/**
 * The fields of a run record (`projects/{id}/generations/{gid}`) this composable reads. The
 * listener that supplies it maps each snapshot to a new object.
 */
export interface GenerationRecord {
  id: string
  status: GenerationRecordStatus
  stage: StageName
  plan: Schemas['GenerationPlan'] | null
  filesDone: string[]
  currentFile: string | null
  changedFiles: Schemas['ChangedFile'][]
  scopes: string[]
  failures: Schemas['ValidationFailure'][]
  summary: string | null
  /** Set when the run failed, or when a completed/partial run was cut short. */
  error: { type: string; title: string; detail: string } | null
  createdAt: Date | null
}

const RUNNING_STATUSES: ReadonlySet<GenerationRecordStatus> = new Set([
  'generating',
  'validating',
  'repairing',
  'saving',
])

export function isRunningStatus(status: GenerationRecordStatus): boolean {
  return RUNNING_STATUSES.has(status)
}

/** `idle`: no run. `live`: reading this tab's stream. `record`: following the run record. */
export type RunMode = 'idle' | 'live' | 'record'

/** A problem shown on the error card. `status` is null when it came from a run record. */
export interface RunProblem {
  type?: string
  title: string
  status: number | null
  detail?: string
  requestId?: string
}

/** What the summary card shows for a completed or partial run. */
export interface RunSummary {
  generationId: string
  status: 'completed' | 'partial'
  /** The problem type that cut the run short, or null. */
  reason: string | null
  summary: string | null
  changedFiles: Schemas['ChangedFile'][]
  scopes: string[]
  failures: Schemas['ValidationFailure'][]
}

/**
 * How the last run ended. A refusal followed from a run record has no reason or example prompt
 * (the record doesn't hold them); the chat history shows the refusal message instead.
 */
export type RunOutcome =
  | { kind: 'done'; event: RunSummary }
  | { kind: 'refused'; reason: string | null; examplePrompt: string | null }
  | { kind: 'error'; problem: RunProblem; retryAfterSeconds?: number }

// How often the elapsed time and the Retry-After countdown refresh. Display only.
const TICK_MS = 1000

const LOST_STREAM: RunProblem = {
  title: 'Lost the connection to the run',
  status: null,
  detail: 'Its progress could not be followed. Check the chat history, or try again.',
}
const FAILED_RUN: RunProblem = {
  title: 'The run failed',
  status: null,
  detail: 'Nothing was changed.',
}

function problemFromApiError(e: ApiError): RunProblem {
  return {
    type: e.type,
    title: e.title,
    status: e.status,
    detail: e.detail,
    requestId: e.requestId,
  }
}

/**
 * The run state of one project's workspace: the stage stepper, the plan card, streamed file text
 * and the outcome card.
 *
 * A run started here is read from its stream (`live`). Without a stream (a page refresh, another
 * tab, or a stream that dropped) the latest run record is followed instead (`record`); it holds
 * the stage, plan and files done, but never the streamed text, so the editor keeps showing the
 * saved files until the run ends. `latestRecord` is the newest run record of the project, from a
 * live listener (null while there is none).
 */
export function useGeneration(projectId: string, latestRecord: Ref<GenerationRecord | null>) {
  const mode = ref<RunMode>('idle')
  const stage = ref<StageName | null>(null)
  const round = ref(0)
  const plan = shallowRef<Schemas['GenerationPlan'] | null>(null)
  const filesDone = shallowRef<ReadonlySet<string>>(new Set())
  const streamBuffers = shallowReactive(new Map<string, string>())
  const currentFile = ref<string | null>(null)
  /** The last file the stream started writing; the editor follows it (and opens its tab). */
  const lastStartedFile = ref<string | null>(null)
  const generationId = ref<string | null>(null)
  const outcome = shallowRef<RunOutcome | null>(null)
  const lastPrompt = ref<string | null>(null)
  const startedAt = ref<number | null>(null)
  const endedAt = ref<number | null>(null)
  const retryAvailableAt = ref<number | null>(null)
  const now = ref(Date.now())

  const isRunning = computed(() => mode.value !== 'idle')
  const elapsedMs = computed(() =>
    startedAt.value === null ? 0 : Math.max(0, (endedAt.value ?? now.value) - startedAt.value),
  )
  /** "No plan provided": the model sent none, or the run moved past planning without one. */
  const noPlan = computed(() =>
    plan.value !== null
      ? !plan.value.provided
      : stage.value !== null && stage.value !== 'checking' && stage.value !== 'planning',
  )
  const retryInSeconds = computed(() =>
    retryAvailableAt.value === null
      ? 0
      : Math.max(0, Math.ceil((retryAvailableAt.value - now.value) / 1000)),
  )
  /** The error card offers Retry; while `retryInSeconds` counts down, it shows but is blocked. */
  const canRetry = computed(
    () => !isRunning.value && lastPrompt.value !== null && outcome.value?.kind === 'error',
  )

  // ----- ticking clock (elapsed time, Retry-After countdown) -----
  let ticker: ReturnType<typeof setInterval> | null = null
  const needsTick = computed(
    () =>
      isRunning.value || (retryAvailableAt.value !== null && now.value < retryAvailableAt.value),
  )
  watch(
    needsTick,
    (on) => {
      if (on && ticker === null) {
        now.value = Date.now()
        ticker = setInterval(() => (now.value = Date.now()), TICK_MS)
      } else if (!on && ticker !== null) {
        clearInterval(ticker)
        ticker = null
      }
    },
    { immediate: true },
  )

  // Runs whose end is already known: their record must not start record mode again.
  const finished = new Set<string>()
  let followId: string | null = null
  let abort: AbortController | null = null
  let runToken = 0
  // Set while waiting for the record of a run whose stream dropped before its record showed up.
  let graceTimer: ReturnType<typeof setTimeout> | null = null

  function clearGrace() {
    if (graceTimer !== null) clearTimeout(graceTimer)
    graceTimer = null
  }

  function resetRun() {
    clearGrace()
    stage.value = null
    round.value = 0
    plan.value = null
    filesDone.value = new Set()
    streamBuffers.clear()
    currentFile.value = null
    lastStartedFile.value = null
    generationId.value = null
    outcome.value = null
    endedAt.value = null
    retryAvailableAt.value = null
  }

  function finish(result: RunOutcome, id: string | null) {
    clearGrace()
    if (id !== null) finished.add(id)
    // The files listener holds the truth once a run is over (saved, or failed back to saved).
    streamBuffers.clear()
    currentFile.value = null
    followId = null
    endedAt.value = Date.now()
    outcome.value = result
    mode.value = 'idle'
  }

  // ----- live stream -----
  function onStreamEvent(e: GenerationStreamEvent) {
    switch (e.name) {
      case 'meta':
        generationId.value = e.data.generationId
        return
      case 'stage':
        stage.value = e.data.name
        round.value = e.data.round
        return
      case 'plan':
        plan.value = e.data
        return
      case 'file_start':
        currentFile.value = e.data.path
        lastStartedFile.value = e.data.path
        streamBuffers.set(e.data.path, '') // a repair round rewrites the file from the start
        return
      case 'token':
        streamBuffers.set(e.data.path, (streamBuffers.get(e.data.path) ?? '') + e.data.text)
        return
      case 'file_end':
        if (currentFile.value === e.data.path) currentFile.value = null
        filesDone.value = new Set([...filesDone.value, e.data.path])
        return
    }
  }

  function onStreamEnd(end: Exclude<GenerationStreamEnd, { kind: 'aborted' }>) {
    switch (end.kind) {
      case 'done': {
        const e = end.event
        if (e.status === 'refused') {
          finish(
            {
              kind: 'refused',
              reason: e.refusal?.reason ?? null,
              examplePrompt: e.refusal?.examplePrompt ?? null,
            },
            e.generationId,
          )
        } else {
          finish(
            {
              kind: 'done',
              event: {
                generationId: e.generationId,
                status: e.status,
                reason: e.reason,
                summary: e.summary,
                changedFiles: e.changedFiles,
                scopes: e.scopes,
                failures: e.failures,
              },
            },
            e.generationId,
          )
        }
        return
      }
      case 'error': {
        const { type, title, status, detail, requestId, generationId: id } = end.event
        finish({ kind: 'error', problem: { type, title, status, detail, requestId } }, id)
        return
      }
      case 'rejected': {
        const seconds = end.error.retryAfterSeconds
        finish(
          {
            kind: 'error',
            problem: problemFromApiError(end.error),
            ...(seconds !== undefined ? { retryAfterSeconds: seconds } : {}),
          },
          null,
        )
        if (seconds !== undefined && seconds > 0)
          retryAvailableAt.value = Date.now() + seconds * 1000
        return
      }
      case 'interrupted':
        // The run may still be going on the server: a retry now would only get a 409. Follow its
        // record instead, as after a refresh; the streamed text is dropped (the record has none).
        streamBuffers.clear()
        currentFile.value = null
        if (end.generationId === null) return finish({ kind: 'error', problem: LOST_STREAM }, null)
        mode.value = 'record'
        followId = end.generationId
        if (latestRecord.value?.id === end.generationId) return applyRecord(latestRecord.value)
        // Its record may not have reached the listener yet: wait for it a little. If it never
        // comes, the run is lost. Not marked finished: if it shows up running later, it is followed.
        graceTimer = setTimeout(() => {
          graceTimer = null
          finish({ kind: 'error', problem: LOST_STREAM }, null)
        }, generationRecordGraceMs)
        return
    }
  }

  /** Starts a run with this prompt. Does nothing while a run is going. */
  async function send(prompt: string): Promise<void> {
    if (isRunning.value) return
    resetRun()
    lastPrompt.value = prompt
    mode.value = 'live'
    startedAt.value = Date.now()
    now.value = startedAt.value
    const token = ++runToken
    const controller = new AbortController()
    abort = controller
    const end = await startGenerationStream(
      projectId,
      prompt,
      (e) => {
        if (token === runToken) onStreamEvent(e)
      },
      controller.signal,
    )
    if (token !== runToken || end.kind === 'aborted') return
    abort = null
    onStreamEnd(end)
  }

  /** Sends the last prompt again, once the error card allows it (not running, Retry-After over). */
  async function retry(): Promise<void> {
    if (!canRetry.value || retryInSeconds.value > 0 || lastPrompt.value === null) return
    await send(lastPrompt.value)
  }

  // ----- run record -----
  function applyRecord(rec: GenerationRecord) {
    stage.value = rec.stage
    plan.value = rec.plan
    filesDone.value = new Set(rec.filesDone)
    currentFile.value = rec.currentFile
    if (isRunningStatus(rec.status)) return
    if (rec.status === 'completed' || rec.status === 'partial') {
      finish(
        {
          kind: 'done',
          event: {
            generationId: rec.id,
            status: rec.status,
            reason: rec.error?.type ?? null,
            summary: rec.summary,
            changedFiles: rec.changedFiles,
            scopes: rec.scopes,
            failures: rec.failures,
          },
        },
        rec.id,
      )
    } else if (rec.status === 'refused') {
      finish({ kind: 'refused', reason: null, examplePrompt: null }, rec.id)
    } else {
      const problem: RunProblem = rec.error
        ? { type: rec.error.type, title: rec.error.title, status: null, detail: rec.error.detail }
        : FAILED_RUN
      finish({ kind: 'error', problem }, rec.id)
    }
  }

  function followRecord(rec: GenerationRecord) {
    resetRun()
    mode.value = 'record'
    followId = rec.id
    generationId.value = rec.id
    startedAt.value = rec.createdAt?.getTime() ?? Date.now()
    applyRecord(rec)
  }

  watch(
    latestRecord,
    (rec) => {
      if (rec === null || mode.value === 'live') return // a live stream is the truth while it lasts
      if (mode.value === 'record') {
        if (rec.id === followId) {
          clearGrace()
          return applyRecord(rec)
        }
        // Still waiting for the dropped run's record: this one is an older run.
        if (graceTimer !== null) return
        // A newer run replaced the one followed, whose end can no longer be seen: stop following.
        mode.value = 'idle'
        followId = null
      }
      // Idle: a run still going (found on load, or started elsewhere) is followed.
      if (isRunningStatus(rec.status) && !finished.has(rec.id)) followRecord(rec)
    },
    { immediate: true },
  )

  onScopeDispose(() => {
    runToken++
    abort?.abort()
    clearGrace()
    if (ticker !== null) clearInterval(ticker)
    ticker = null
  })

  return {
    mode: readonly(mode),
    stage: readonly(stage),
    round: readonly(round),
    plan: readonly(plan),
    noPlan,
    filesDone: readonly(filesDone),
    /** Streamed text per path while a live run writes it; empty otherwise. */
    streamBuffers: streamBuffers as ReadonlyMap<string, string>,
    currentFile: readonly(currentFile),
    lastStartedFile: readonly(lastStartedFile),
    generationId: readonly(generationId),
    isRunning,
    startedAt: readonly(startedAt),
    elapsedMs,
    outcome: readonly(outcome),
    lastPrompt: readonly(lastPrompt),
    retryAvailableAt: readonly(retryAvailableAt),
    retryInSeconds,
    canRetry,
    send,
    retry,
  }
}
