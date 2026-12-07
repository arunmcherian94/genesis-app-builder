import { describe, expect, it } from 'vitest'
import type { GenerationRecord, RunOutcome } from '@/composables/useGeneration'
import { showLiveSummary, summaryFromRecord } from './chatRun'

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
