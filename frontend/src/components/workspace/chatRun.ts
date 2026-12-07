import type { GenerationRecord, RunOutcome, RunSummary } from '@/composables/useGeneration'
import type { MessageItem } from '@/composables/useMessages'

/** The summary card data for a message's joined run record; null unless it completed or ended partial. */
export function summaryFromRecord(rec: GenerationRecord | null): RunSummary | null {
  if (rec === null || (rec.status !== 'completed' && rec.status !== 'partial')) return null
  return {
    generationId: rec.id,
    status: rec.status,
    reason: null,
    summary: rec.summary,
    changedFiles: rec.changedFiles,
    scopes: rec.scopes,
    failures: rec.failures,
  }
}

/**
 * The live `done` summary shows only until the history holds the summary message of the same
 * run, so the card never appears twice. Other outcomes are not summaries (false).
 */
export function showLiveSummary(
  outcome: RunOutcome | null,
  messages: readonly Pick<MessageItem, 'kind' | 'generationId'>[],
): outcome is Extract<RunOutcome, { kind: 'done' }> {
  if (outcome === null || outcome.kind !== 'done') return false
  const id = outcome.event.generationId
  return !messages.some((m) => m.kind === 'summary' && m.generationId === id)
}
