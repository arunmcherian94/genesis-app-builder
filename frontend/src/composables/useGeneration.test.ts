import { effectScope, nextTick, shallowRef } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GenerationStreamEnd, GenerationStreamEvent } from './useGenerationStream'

/** One stream per send: the test pushes events into it and decides how it ends. */
interface FakeStream {
  projectId: string
  prompt: string
  emit: (e: GenerationStreamEvent) => void
  end: (e: GenerationStreamEnd) => void
  signal?: AbortSignal
}
const streams: FakeStream[] = []
// useGeneration imports ApiError from lib/api, which imports the Firebase SDK setup; without
// this mock the real init runs and fails in CI, where there is no Firebase web config.
vi.mock('@/lib/firebase', () => ({ auth: { currentUser: null } }))
vi.mock('./useGenerationStream', () => ({
  startGenerationStream: (
    projectId: string,
    prompt: string,
    onEvent: (e: GenerationStreamEvent) => void,
    signal?: AbortSignal,
  ) =>
    new Promise<GenerationStreamEnd>((resolve) => {
      streams.push({ projectId, prompt, emit: onEvent, end: resolve, signal })
    }),
}))

import { generationRecordGraceMs } from '@/config'
import { ApiError } from '@/lib/api'
import { useGeneration, type GenerationRecord } from './useGeneration'

const plan = {
  steps: ['Search box', 'Contact list'],
  files: ['src/App.vue', 'src/components/List.vue'],
  apis: ['contacts.search'],
  assumptions: ['None'],
  provided: true,
}
const usage = { inputTokens: 1, outputTokens: 2, costUsd: 0.01, durationMs: 5 }
const doneEvent = (over: Record<string, unknown> = {}) =>
  ({
    kind: 'done',
    event: {
      generationId: 'g1',
      status: 'completed',
      reason: null,
      summary: 'Built a dashboard',
      refusal: null,
      snapshotId: 's1',
      changedFiles: [{ path: 'src/App.vue', change: 'added' }],
      scopes: ['contacts.readonly'],
      failures: [],
      usage,
      ...over,
    },
  }) as GenerationStreamEnd

function record(over: Partial<GenerationRecord> = {}): GenerationRecord {
  return {
    id: 'g1',
    status: 'generating',
    stage: 'generating',
    plan,
    filesDone: ['src/App.vue'],
    currentFile: 'src/components/List.vue',
    changedFiles: [],
    scopes: [],
    failures: [],
    summary: null,
    error: null,
    createdAt: new Date(Date.now() - 5000),
    ...over,
  }
}

const scopes: ReturnType<typeof effectScope>[] = []
function mount(initial: GenerationRecord | null = null) {
  const latest = shallowRef<GenerationRecord | null>(initial)
  const scope = effectScope()
  scopes.push(scope)
  const gen = scope.run(() => useGeneration('p1', latest))!
  return { gen, latest, scope }
}

/** Sends and waits until the fake stream exists. */
async function sendLive(gen: ReturnType<typeof mount>['gen'], prompt = 'build it') {
  const before = streams.length
  const sent = gen.send(prompt)
  await vi.waitFor(() => expect(streams.length).toBe(before + 1))
  return { stream: streams[streams.length - 1]!, sent }
}

beforeEach(() => {
  streams.length = 0
  vi.useFakeTimers()
})
afterEach(() => {
  scopes.splice(0).forEach((s) => s.stop())
  vi.useRealTimers()
})

describe('useGeneration: live stream', () => {
  it('stage events drive the stepper', async () => {
    const { gen } = mount()
    const { stream } = await sendLive(gen)
    expect(stream.projectId).toBe('p1')
    expect(gen.mode.value).toBe('live')
    stream.emit({ name: 'meta', data: { generationId: 'g1', projectId: 'p1', protocol: 1 } })
    stream.emit({ name: 'stage', data: { name: 'checking', round: 0 } })
    expect(gen.stage.value).toBe('checking')
    stream.emit({ name: 'stage', data: { name: 'repairing', round: 1 } })
    expect(gen.stage.value).toBe('repairing')
    expect(gen.round.value).toBe(1)
    expect(gen.generationId.value).toBe('g1')
    // The elapsed time ticks from Send.
    await vi.advanceTimersByTimeAsync(3000)
    expect(gen.elapsedMs.value).toBeGreaterThanOrEqual(3000)
  })

  it('file_end ticks the plan', async () => {
    const { gen } = mount()
    const { stream } = await sendLive(gen)
    stream.emit({ name: 'stage', data: { name: 'planning', round: 0 } })
    expect(gen.noPlan.value).toBe(false)
    stream.emit({ name: 'plan', data: plan })
    expect(gen.plan.value).toEqual(plan)
    stream.emit({ name: 'file_start', data: { path: 'src/App.vue', round: 0 } })
    expect(gen.filesDone.value.has('src/App.vue')).toBe(false)
    stream.emit({ name: 'file_end', data: { path: 'src/App.vue', bytes: 10 } })
    expect([...gen.filesDone.value]).toEqual(['src/App.vue'])
    expect(gen.currentFile.value).toBeNull()
  })

  it('flags "no plan" when the plan was not provided or never arrived', async () => {
    const { gen } = mount()
    const { stream } = await sendLive(gen)
    stream.emit({ name: 'stage', data: { name: 'generating', round: 0 } })
    expect(gen.noPlan.value).toBe(true)
    stream.emit({ name: 'plan', data: { ...plan, provided: false } })
    expect(gen.noPlan.value).toBe(true)
  })

  it('tokens append to the right file', async () => {
    const { gen } = mount()
    const { stream } = await sendLive(gen)
    stream.emit({ name: 'file_start', data: { path: 'a.ts', round: 0 } })
    stream.emit({ name: 'token', data: { path: 'a.ts', text: 'const ' } })
    stream.emit({ name: 'file_start', data: { path: 'b.ts', round: 0 } })
    stream.emit({ name: 'token', data: { path: 'b.ts', text: 'B' } })
    stream.emit({ name: 'token', data: { path: 'a.ts', text: 'x = 1' } })
    expect(gen.streamBuffers.get('a.ts')).toBe('const x = 1')
    expect(gen.streamBuffers.get('b.ts')).toBe('B')
    // A repair round rewrites a file from the start.
    stream.emit({ name: 'file_start', data: { path: 'a.ts', round: 1 } })
    expect(gen.streamBuffers.get('a.ts')).toBe('')
  })

  it('new file opens a tab', async () => {
    const { gen } = mount()
    const { stream } = await sendLive(gen)
    expect(gen.lastStartedFile.value).toBeNull()
    stream.emit({ name: 'file_start', data: { path: 'src/components/New.vue', round: 0 } })
    expect(gen.lastStartedFile.value).toBe('src/components/New.vue')
    expect(gen.currentFile.value).toBe('src/components/New.vue')
    stream.emit({ name: 'file_end', data: { path: 'src/components/New.vue', bytes: 3 } })
    expect(gen.lastStartedFile.value).toBe('src/components/New.vue') // still the file to show
  })

  it('read-only while running', async () => {
    const { gen } = mount()
    expect(gen.isRunning.value).toBe(false)
    const { stream, sent } = await sendLive(gen)
    expect(gen.isRunning.value).toBe(true)
    // A second send while running is ignored.
    void gen.send('another')
    expect(streams).toHaveLength(1)
    stream.end(doneEvent())
    await sent
    expect(gen.isRunning.value).toBe(false)
  })

  it('done drops streamed text', async () => {
    const { gen } = mount()
    const { stream, sent } = await sendLive(gen)
    stream.emit({ name: 'file_start', data: { path: 'a.ts', round: 0 } })
    stream.emit({ name: 'token', data: { path: 'a.ts', text: 'abc' } })
    stream.end(doneEvent())
    await sent
    expect(gen.streamBuffers.size).toBe(0)
    expect(gen.mode.value).toBe('idle')
    expect(gen.outcome.value).toMatchObject({
      kind: 'done',
      event: {
        status: 'completed',
        summary: 'Built a dashboard',
        changedFiles: [{ path: 'src/App.vue', change: 'added' }],
        scopes: ['contacts.readonly'],
      },
    })
    // The elapsed time stops at the end.
    const at = gen.elapsedMs.value
    await vi.advanceTimersByTimeAsync(5000)
    expect(gen.elapsedMs.value).toBe(at)
  })

  it('partial lists failures', async () => {
    const { gen } = mount()
    const { stream, sent } = await sendLive(gen)
    const failures = [{ path: 'src/App.vue', rule: 'compile', message: 'Unexpected token' }]
    stream.end(doneEvent({ status: 'partial', reason: 'https://x/budget-exceeded', failures }))
    await sent
    expect(gen.outcome.value).toMatchObject({
      kind: 'done',
      event: { status: 'partial', reason: 'https://x/budget-exceeded', failures },
    })
  })

  it('refused offers the example prompt', async () => {
    const { gen } = mount()
    const { stream, sent } = await sendLive(gen)
    stream.end(
      doneEvent({
        status: 'refused',
        summary: null,
        changedFiles: [],
        scopes: [],
        refusal: { reason: 'Not an app', examplePrompt: 'Build a contact list' },
      }),
    )
    await sent
    expect(gen.outcome.value).toEqual({
      kind: 'refused',
      reason: 'Not an app',
      examplePrompt: 'Build a contact list',
    })
  })

  it('error event → retry sends the same prompt', async () => {
    const { gen } = mount()
    const { stream, sent } = await sendLive(gen, 'my prompt')
    stream.end({
      kind: 'error',
      event: {
        type: 'https://x/internal',
        title: 'Internal error',
        status: 500,
        detail: 'Nothing was changed.',
        instance: '/v1/projects/p1/generations',
        requestId: 'r1',
        generationId: 'g1',
      },
    })
    await sent
    expect(gen.outcome.value).toMatchObject({
      kind: 'error',
      problem: { title: 'Internal error', status: 500, detail: 'Nothing was changed.' },
    })
    expect(gen.canRetry.value).toBe(true)
    void gen.retry()
    await vi.waitFor(() => expect(streams).toHaveLength(2))
    expect(streams[1]!.prompt).toBe('my prompt')
    expect(gen.outcome.value).toBeNull()
  })

  it('429 disables retry until Retry-After', async () => {
    const { gen } = mount()
    const { stream, sent } = await sendLive(gen, 'p')
    stream.end({
      kind: 'rejected',
      error: new ApiError({
        status: 429,
        title: 'Too many requests',
        detail: 'Slow down.',
        retryAfterSeconds: 30,
      }),
    })
    await sent
    expect(gen.outcome.value).toMatchObject({
      kind: 'error',
      problem: { status: 429, detail: 'Slow down.' },
      retryAfterSeconds: 30,
    })
    // The button is offered at once, but the countdown blocks it.
    expect(gen.canRetry.value).toBe(true)
    expect(gen.retryInSeconds.value).toBe(30)
    await gen.retry()
    expect(streams).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(29_000)
    expect(gen.retryInSeconds.value).toBe(1)
    await gen.retry()
    expect(streams).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(gen.retryInSeconds.value).toBe(0)
    expect(gen.canRetry.value).toBe(true)
    void gen.retry()
    await vi.waitFor(() => expect(streams).toHaveLength(2))
  })

  it('interrupted → follows the record; record failed → retry', async () => {
    const { gen, latest } = mount()
    const { stream, sent } = await sendLive(gen, 'my prompt')
    stream.emit({ name: 'meta', data: { generationId: 'g1', projectId: 'p1', protocol: 1 } })
    stream.emit({ name: 'file_start', data: { path: 'src/App.vue', round: 0 } })
    stream.emit({ name: 'token', data: { path: 'src/App.vue', text: 'abc' } })
    latest.value = record({ stage: 'generating', filesDone: [] })
    await nextTick()
    expect(gen.mode.value).toBe('live') // the stream wins while it lasts
    stream.end({ kind: 'interrupted', reason: 'network', generationId: 'g1' })
    await sent
    expect(gen.mode.value).toBe('record')
    expect(gen.isRunning.value).toBe(true)
    expect(gen.streamBuffers.size).toBe(0)
    expect(gen.outcome.value).toBeNull()
    expect(gen.canRetry.value).toBe(false)

    latest.value = record({ status: 'validating', stage: 'validating', filesDone: ['src/App.vue'] })
    await nextTick()
    expect(gen.stage.value).toBe('validating')
    expect([...gen.filesDone.value]).toEqual(['src/App.vue'])

    latest.value = record({
      status: 'failed',
      error: { type: 'https://x/internal', title: 'Internal error', detail: 'Nothing changed.' },
    })
    await nextTick()
    expect(gen.mode.value).toBe('idle')
    expect(gen.outcome.value).toMatchObject({
      kind: 'error',
      problem: { title: 'Internal error', detail: 'Nothing changed.', status: null },
    })
    expect(gen.canRetry.value).toBe(true)
    void gen.retry()
    await vi.waitFor(() => expect(streams).toHaveLength(2))
    expect(streams[1]!.prompt).toBe('my prompt')
  })

  it('interrupted, record arrives within the grace period → followed, no error card', async () => {
    const { gen, latest } = mount()
    latest.value = record({ id: 'g0', status: 'completed' }) // the previous run
    const { stream, sent } = await sendLive(gen)
    stream.emit({ name: 'meta', data: { generationId: 'g9', projectId: 'p1', protocol: 1 } })
    stream.end({ kind: 'interrupted', reason: 'network', generationId: 'g9' })
    await sent
    expect(gen.mode.value).toBe('record')
    // An update of an older run while waiting is not this run: keep waiting.
    latest.value = record({ id: 'g0', status: 'completed', summary: 'old' })
    await nextTick()
    expect(gen.mode.value).toBe('record')
    await vi.advanceTimersByTimeAsync(generationRecordGraceMs - 1)
    latest.value = record({ id: 'g9', stage: 'validating', status: 'validating' })
    await nextTick()
    expect(gen.stage.value).toBe('validating')
    // The grace timer is gone: no error card later.
    await vi.advanceTimersByTimeAsync(generationRecordGraceMs)
    expect(gen.mode.value).toBe('record')
    expect(gen.outcome.value).toBeNull()
    latest.value = record({ id: 'g9', status: 'completed', summary: 'Done' })
    await nextTick()
    expect(gen.outcome.value).toMatchObject({ kind: 'done', event: { generationId: 'g9' } })
  })

  it('interrupted, record arrives ended within the grace period → its outcome', async () => {
    const { gen, latest } = mount()
    const { stream, sent } = await sendLive(gen)
    stream.end({ kind: 'interrupted', reason: 'closed', generationId: 'g9' })
    await sent
    latest.value = record({ id: 'g9', status: 'failed', error: null })
    await nextTick()
    expect(gen.mode.value).toBe('idle')
    expect(gen.outcome.value).toMatchObject({ kind: 'error', problem: { title: 'The run failed' } })
  })

  it('no record within the grace period → error with retry', async () => {
    const { gen } = mount()
    const { stream, sent } = await sendLive(gen)
    stream.emit({ name: 'meta', data: { generationId: 'g9', projectId: 'p1', protocol: 1 } })
    stream.end({ kind: 'interrupted', reason: 'closed', generationId: 'g9' })
    await sent
    expect(gen.mode.value).toBe('record')
    expect(gen.canRetry.value).toBe(false)
    await vi.advanceTimersByTimeAsync(generationRecordGraceMs - 1)
    expect(gen.outcome.value).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(gen.mode.value).toBe('idle')
    expect(gen.outcome.value).toMatchObject({
      kind: 'error',
      problem: { title: 'Lost the connection to the run' },
    })
    expect(gen.canRetry.value).toBe(true)
  })

  it('disposing clears the grace timer', async () => {
    const { gen, scope } = mount()
    const { stream, sent } = await sendLive(gen)
    stream.end({ kind: 'interrupted', reason: 'closed', generationId: 'g9' })
    await sent
    scope.stop()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(generationRecordGraceMs)
    expect(gen.outcome.value).toBeNull()
  })

  it('interrupted → record ends completed → its summary', async () => {
    const { gen, latest } = mount()
    latest.value = record({ status: 'saving', stage: 'saving' })
    const { stream, sent } = await sendLive(gen)
    stream.end({ kind: 'interrupted', reason: 'idle-timeout', generationId: 'g1' })
    await sent
    expect(gen.mode.value).toBe('record')
    latest.value = record({ status: 'completed', summary: 'Done', scopes: ['s'] })
    await nextTick()
    expect(gen.mode.value).toBe('idle')
    expect(gen.outcome.value).toMatchObject({
      kind: 'done',
      event: { generationId: 'g1', status: 'completed', summary: 'Done', scopes: ['s'] },
    })
  })

  it('a finished live run is not followed again when its record catches up', async () => {
    const { gen, latest } = mount()
    const { stream, sent } = await sendLive(gen)
    stream.end(doneEvent())
    await sent
    latest.value = record({ status: 'saving', stage: 'saving' }) // a late snapshot
    await nextTick()
    expect(gen.mode.value).toBe('idle')
    expect(gen.outcome.value?.kind).toBe('done')
  })

  it('aborts the stream when the scope is disposed', async () => {
    const { gen, scope } = mount()
    const { stream } = await sendLive(gen)
    scope.stop()
    expect(stream.signal?.aborted).toBe(true)
  })
})

describe('useGeneration: run record', () => {
  it('running record on load → progress from the record, read-only', () => {
    const { gen } = mount(record({ status: 'repairing', stage: 'repairing' }))
    expect(gen.mode.value).toBe('record')
    expect(gen.isRunning.value).toBe(true)
    expect(gen.stage.value).toBe('repairing')
    expect(gen.plan.value).toEqual(plan)
    expect([...gen.filesDone.value]).toEqual(['src/App.vue'])
    expect(gen.currentFile.value).toBe('src/components/List.vue')
    expect(gen.streamBuffers.size).toBe(0) // the record has no streamed text
    expect(gen.elapsedMs.value).toBeGreaterThanOrEqual(5000) // from the record's createdAt
    void gen.send('blocked while running')
    expect(streams).toHaveLength(0)
  })

  it('record ends → back to idle', async () => {
    const { gen, latest } = mount(record())
    latest.value = record({
      status: 'partial',
      summary: 'Most of it',
      failures: [{ path: 'src/App.vue', rule: 'compile', message: 'bad' }],
      error: { type: 'https://x/budget-exceeded', title: 'Budget', detail: 'd' },
    })
    await nextTick()
    expect(gen.mode.value).toBe('idle')
    expect(gen.isRunning.value).toBe(false)
    expect(gen.outcome.value).toMatchObject({
      kind: 'done',
      event: { status: 'partial', reason: 'https://x/budget-exceeded', summary: 'Most of it' },
    })
  })

  it('a refused record ends idle with a refusal without text', async () => {
    const { gen, latest } = mount(record({ stage: 'planning' }))
    latest.value = record({ status: 'refused', stage: 'planning' })
    await nextTick()
    expect(gen.outcome.value).toEqual({ kind: 'refused', reason: null, examplePrompt: null })
  })

  it('a finished record on load is not followed', () => {
    const { gen } = mount(record({ status: 'completed' }))
    expect(gen.mode.value).toBe('idle')
    expect(gen.outcome.value).toBeNull()
  })

  it('a newer run replacing the followed one is followed instead', async () => {
    const { gen, latest } = mount(record())
    latest.value = record({ id: 'g2', stage: 'checking', plan: null, filesDone: [] })
    await nextTick()
    expect(gen.mode.value).toBe('record')
    expect(gen.generationId.value).toBe('g2')
    expect(gen.stage.value).toBe('checking')
  })
})
