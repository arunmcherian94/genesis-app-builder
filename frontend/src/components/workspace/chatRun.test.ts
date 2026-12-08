import { describe, expect, it } from 'vitest'
import type { GenerationRecord, RunOutcome } from '@/composables/useGeneration'
import {
  duplicateOutcomeMessageId,
  editorNotice,
  errorCardView,
  keepPromptAfterSend,
  retryButtonState,
  runAnchorIndex,
  showLiveSummary,
  splitPlanFile,
  summaryFromRecord,
  tabsToKeepAfterRun,
  UNSAVED_HINT,
} from './chatRun'

function rec(status: GenerationRecord['status']): GenerationRecord {
  return {
    id: 'g1',
    status,
    stage: 'saving',
    plan: null,
    filesDone: [],
    currentFile: null,
    changedFiles: [],
    scopes: ['contacts.readonly'],
    failures: [],
    summary: 'Built it',
    error: null,
    createdAt: null,
  }
}

const done: RunOutcome = {
  kind: 'done',
  event: {
    generationId: 'g1',
    status: 'completed',
    reason: null,
    summary: 's',
    changedFiles: [],
    scopes: [],
    failures: [],
  },
}

describe('summaryFromRecord', () => {
  it('builds a summary for completed and partial runs', () => {
    expect(summaryFromRecord(rec('completed'))).toMatchObject({
      generationId: 'g1',
      status: 'completed',
      reason: null,
      summary: 'Built it',
      scopes: ['contacts.readonly'],
    })
    expect(summaryFromRecord(rec('partial'))?.status).toBe('partial')
  })
  it('is null for other statuses and a missing record', () => {
    for (const s of ['failed', 'refused', 'generating'] as const)
      expect(summaryFromRecord(rec(s))).toBeNull()
    expect(summaryFromRecord(null)).toBeNull()
  })
})

describe('showLiveSummary', () => {
  it('shows a done outcome until the history has its summary message', () => {
    expect(showLiveSummary(done, [])).toBe(true)
    expect(showLiveSummary(done, [{ kind: 'summary', generationId: 'g2' }])).toBe(true)
    expect(showLiveSummary(done, [{ kind: 'prompt', generationId: 'g1' }])).toBe(true)
    expect(showLiveSummary(done, [{ kind: 'summary', generationId: 'g1' }])).toBe(false)
  })
  it('is false for no outcome and for non-done outcomes', () => {
    expect(showLiveSummary(null, [])).toBe(false)
    expect(showLiveSummary({ kind: 'refused', reason: null, examplePrompt: null }, [])).toBe(false)
  })
})

describe('retryButtonState', () => {
  it('is enabled with no countdown and nothing unsaved', () => {
    expect(retryButtonState(0, false)).toEqual({ disabled: false, label: 'Retry', hint: null })
  })
  it('counts down while Retry-After runs', () => {
    expect(retryButtonState(12, false)).toEqual({
      disabled: true,
      label: 'Retry in 0:12',
      hint: null,
    })
  })
  it('is blocked with the Send hint while files are dirty', () => {
    expect(retryButtonState(0, true)).toEqual({
      disabled: true,
      label: 'Retry',
      hint: UNSAVED_HINT,
    })
    expect(retryButtonState(5, true)).toMatchObject({ disabled: true, label: 'Retry in 0:05' })
  })
})

describe('tabsToKeepAfterRun', () => {
  it('keeps the added and modified files of a done run', () => {
    const outcome: RunOutcome = {
      ...done,
      event: {
        ...done.event,
        changedFiles: [
          { path: 'src/New.vue', change: 'added' },
          { path: 'src/App.vue', change: 'modified' },
          { path: 'src/Old.vue', change: 'deleted' },
        ],
      },
    }
    expect(tabsToKeepAfterRun(outcome)).toEqual(['src/New.vue', 'src/App.vue'])
  })
  it('keeps nothing after a refusal or an error', () => {
    expect(tabsToKeepAfterRun({ kind: 'refused', reason: null, examplePrompt: null })).toEqual([])
    expect(tabsToKeepAfterRun({ kind: 'error', problem: { title: 't', status: 500 } })).toEqual([])
  })
})

describe('runAnchorIndex', () => {
  const msgs = [
    { role: 'user' as const, generationId: 'g1' },
    { role: 'assistant' as const, generationId: 'g1' },
    { role: 'user' as const, generationId: 'g2' },
    { role: 'assistant' as const, generationId: 'g2' },
  ]

  it('puts the run area before the run’s summary, not after it', () => {
    expect(runAnchorIndex(msgs, 'g2')).toBe(3)
    expect(runAnchorIndex(msgs, 'g1')).toBe(1)
  })

  it('goes last while the run has no assistant message yet', () => {
    expect(runAnchorIndex(msgs.slice(0, 3), 'g2')).toBe(-1)
    expect(runAnchorIndex(msgs, null)).toBe(-1)
  })
})

describe('splitPlanFile', () => {
  it('takes the path before a colon note', () => {
    expect(splitPlanFile('src/main.ts: mounts the app')).toEqual({
      path: 'src/main.ts',
      note: 'mounts the app',
    })
  })

  it('takes the path before a space or dash note, or the whole entry', () => {
    expect(splitPlanFile('src/App.vue - layout').path).toBe('src/App.vue')
    expect(splitPlanFile('src/styles.css')).toEqual({ path: 'src/styles.css', note: '' })
  })
})

describe('duplicateOutcomeMessageId', () => {
  const msgs = [
    { id: 'm1', role: 'user' as const, kind: 'prompt' as const, generationId: 'g1' },
    { id: 'm2', role: 'assistant' as const, kind: 'refusal' as const, generationId: 'g1' },
    { id: 'm3', role: 'assistant' as const, kind: 'error' as const, generationId: 'g2' },
  ]
  const refused: RunOutcome = { kind: 'refused', reason: 'r', examplePrompt: 'e' }
  const failed: RunOutcome = { kind: 'error', problem: { title: 't', status: null } }

  it('hides the saved refusal of the run whose live card is showing', () => {
    expect(duplicateOutcomeMessageId(msgs, refused, 'g1')).toBe('m2')
  })

  it('hides the saved error of a failed run', () => {
    expect(duplicateOutcomeMessageId(msgs, failed, 'g2')).toBe('m3')
  })

  it('hides nothing for another run, no outcome, or a pre-stream error', () => {
    expect(duplicateOutcomeMessageId(msgs, refused, 'g2')).toBeNull()
    expect(duplicateOutcomeMessageId(msgs, null, 'g1')).toBeNull()
    expect(duplicateOutcomeMessageId(msgs, failed, null)).toBeNull()
  })
})

describe('editorNotice', () => {
  it('says new code comes at the end when following the run record (refresh mid-run)', () => {
    expect(editorNotice('record')).toMatchObject({ tone: 'warning' })
    expect(editorNotice('record')?.text).toContain('New code appears here when it finishes')
  })

  it('says read-only during a live run, and nothing when idle', () => {
    expect(editorNotice('live')).toEqual({
      text: 'Read-only while the run writes the code',
      tone: 'info',
    })
    expect(editorNotice('idle')).toBeNull()
  })
})

describe('keepPromptAfterSend', () => {
  const rejected: RunOutcome = { kind: 'error', problem: { title: 'Too many requests', status: 429 } }
  it('keeps the prompt when the send was refused before a run started', () => {
    expect(keepPromptAfterSend(rejected, null)).toBe(true)
  })
  it('does not when a run started (its prompt is in the chat) or the run ended otherwise', () => {
    expect(keepPromptAfterSend(rejected, 'g1')).toBe(false)
    expect(keepPromptAfterSend(done, 'g1')).toBe(false)
    expect(keepPromptAfterSend(null, null)).toBe(false)
  })
})

describe('errorCardView', () => {
  const base = 'https://genesis-app-builder-989e5.web.app/problems/'
  it('shows the rate limit calmly, with an m:ss countdown and no request ID', () => {
    const v = errorCardView(
      {
        type: `${base}rate-limited`,
        title: 'Too many requests',
        status: 429,
        detail: 'Too many requests; try again in 505 seconds.',
        requestId: 'r1',
      },
      505,
    )
    expect(v).toEqual({
      tone: 'neutral',
      title: 'Generation limit reached',
      detail: "You've used the generations allowed for now. You can send again in 8:25.",
      showRequestId: false,
    })
  })
  it('says "now" once the countdown is over', () => {
    const v = errorCardView({ type: `${base}rate-limited`, title: 'x', status: 429 }, 0)
    expect(v.detail).toContain('You can send again now.')
  })
  it('shows the spend cap with hours for a long wait', () => {
    const v = errorCardView({ type: `${base}spend-cap-reached`, title: 'x', status: 503 }, 5 * 3600)
    expect(v).toMatchObject({ tone: 'neutral', showRequestId: false })
    expect(v.detail).toContain('You can send again in 5 h.')
  })
  it('treats a run already going as expected', () => {
    const v = errorCardView({ type: `${base}generation-in-progress`, title: 'x', status: 409 }, 0)
    expect(v).toMatchObject({ tone: 'neutral', title: 'Another generation is running' })
  })
  it('keeps other problems as errors, dropping a detail that repeats the title', () => {
    expect(
      errorCardView({ type: `${base}internal`, title: 'Internal server error', status: 500, detail: 'Internal server error' }, 0),
    ).toEqual({ tone: 'error', title: 'Internal server error', detail: null, showRequestId: true })
    expect(
      errorCardView({ title: 'Lost the connection to the run', status: null, detail: 'Check the chat.' }, 0),
    ).toMatchObject({ tone: 'error', detail: 'Check the chat.' })
  })
})
