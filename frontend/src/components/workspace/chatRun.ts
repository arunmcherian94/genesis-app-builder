import type { DeepReadonly } from 'vue'
import type {
  GenerationRecord,
  RunOutcome,
  RunProblem,
  RunSummary,
} from '@/composables/useGeneration'
import type { MessageItem } from '@/composables/useMessages'
import { formatWait } from './format'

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

/** Why Send and Retry are blocked while the editor holds unsaved edits (spec S7, small call d). */
export const UNSAVED_HINT = 'Save or discard your changes first'

/** How the error card's Retry button looks, once the card offers Retry at all. */
export interface RetryButtonState {
  disabled: boolean
  label: string
  /** Shown next to the button while it is blocked by unsaved edits. */
  hint: string | null
}

/**
 * Retry is blocked while a Retry-After countdown runs, and, like Send, while any file has unsaved
 * edits: the run must build on what is saved.
 */
export function retryButtonState(retryInSeconds: number, dirty: boolean): RetryButtonState {
  const waiting = retryInSeconds > 0
  return {
    disabled: waiting || dirty,
    label: waiting ? `Retry in ${formatWait(retryInSeconds)}` : 'Retry',
    hint: dirty ? UNSAVED_HINT : null,
  }
}

/**
 * The tabs to keep open when a run ends, before the files snapshot catches up: the files a `done`
 * run added or modified (their snapshot is on its way). A refused or failed run writes nothing,
 * so nothing is kept and the tabs of files it only streamed close at once.
 */
export function tabsToKeepAfterRun(outcome: DeepReadonly<RunOutcome>): string[] {
  if (outcome.kind !== 'done') return []
  return outcome.event.changedFiles.filter((f) => f.change !== 'deleted').map((f) => f.path)
}

/**
 * Where the run area (stepper + plan card) sits in the chat: just before the first assistant
 * message of that run (its summary, refusal or error), so the chat reads prompt → plan → result.
 * -1 when the run has no assistant message yet (it is still going): the run area goes last.
 */
export function runAnchorIndex(
  messages: readonly Pick<MessageItem, 'role' | 'generationId'>[],
  generationId: string | null,
): number {
  if (generationId === null) return -1
  return messages.findIndex((m) => m.role === 'assistant' && m.generationId === generationId)
}

/**
 * A plan file entry is written as `path` or `path: what it does`. A valid path has no spaces or
 * colons, so the path is everything before the first one. Used to tick the entry on `file_end`.
 */
export function splitPlanFile(entry: string): { path: string; note: string } {
  const match = /^([^\s:]+)[\s:]*(.*)$/.exec(entry.trim())
  return match ? { path: match[1] ?? '', note: match[2] ?? '' } : { path: entry, note: '' }
}

/**
 * A refused or failed run is also saved as a chat message (its refusal or error text). While the
 * live card for that run is on screen (it has "Use this prompt" or Retry), that message is hidden
 * so the answer doesn't appear twice; after a reload only the message remains. Returns the ID of
 * the message to hide, or null.
 */
export function duplicateOutcomeMessageId(
  messages: readonly Pick<MessageItem, 'id' | 'role' | 'kind' | 'generationId'>[],
  outcome: DeepReadonly<RunOutcome> | null,
  generationId: string | null,
): string | null {
  if (outcome === null || generationId === null) return null
  const kind = outcome.kind === 'refused' ? 'refusal' : outcome.kind === 'error' ? 'error' : null
  if (kind === null) return null
  const match = messages.find(
    (m) => m.role === 'assistant' && m.kind === kind && m.generationId === generationId,
  )
  return match?.id ?? null
}

/** A notice for the code panel while a run is going: its text and how loudly it shows. */
export interface EditorNotice {
  text: string
  /** `info`: a quiet toolbar line. `warning`: an amber bar above the editor (easy to miss otherwise). */
  tone: 'info' | 'warning'
}

/**
 * The code panel's notice while a run is going (spec S7 AC9). Following the run record (after a
 * refresh, or a dropped stream) the editor shows the files as saved before the run, because the
 * record holds no streamed text: a warning, since the code on screen is not what is being written.
 * A live run streams the code into the tabs: a quiet line.
 */
export function editorNotice(mode: 'idle' | 'live' | 'record'): EditorNotice | null {
  if (mode === 'record')
    return {
      text: 'A run is in progress. New code appears here when it finishes; the editor shows the files as they were before it.',
      tone: 'warning',
    }
  if (mode === 'live') return { text: 'Read-only while the run writes the code', tone: 'info' }
  return null
}

/**
 * True when a send ended without a run on the server: an error and no run ID (refused before the
 * stream, e.g. a limit or a run in progress, or the stream never started). The prompt was not
 * saved to the chat, so the box gets it back.
 */
export function keepPromptAfterSend(
  outcome: DeepReadonly<RunOutcome> | null,
  generationId: string | null,
): boolean {
  return outcome?.kind === 'error' && generationId === null
}

/** How the error card shows a problem. */
export interface ErrorCardView {
  /** `neutral` for an expected limit (not the user's or our fault), `error` for a failure. */
  tone: 'neutral' | 'error'
  title: string
  /** The line under the title, or null when there is nothing to add to it. */
  detail: string | null
  /** The request ID helps report a failure; it is noise on an expected limit. */
  showRequestId: boolean
}

/** The problem type's last path segment (`…/problems/rate-limited` → `rate-limited`). */
function problemName(type: string | undefined): string {
  return type === undefined ? '' : (type.split('/').pop() ?? '')
}

function sendAgainLine(retryInSeconds: number): string {
  return retryInSeconds > 0
    ? `You can send again in ${formatWait(retryInSeconds)}.`
    : 'You can send again now.'
}

/**
 * Expected limits get a calm card in plain words with a live countdown; anything else stays an
 * error card, without a detail line that only repeats the title. Display only: the server's
 * problem text is unchanged.
 */
export function errorCardView(problem: DeepReadonly<RunProblem>, retryInSeconds: number): ErrorCardView {
  switch (problemName(problem.type)) {
    case 'rate-limited':
      return {
        tone: 'neutral',
        title: 'Generation limit reached',
        detail: `You've used the generations allowed for now. ${sendAgainLine(retryInSeconds)}`,
        showRequestId: false,
      }
    case 'spend-cap-reached':
      return {
        tone: 'neutral',
        title: "Today's generation budget is used up",
        detail: `Genesis has reached its daily spending limit for all users. ${sendAgainLine(retryInSeconds)}`,
        showRequestId: false,
      }
    case 'generation-in-progress':
      return {
        tone: 'neutral',
        title: 'Another generation is running',
        detail: 'Wait for it to finish (it may be in another tab), then try again.',
        showRequestId: false,
      }
  }
  const detail = problem.detail?.trim() ?? ''
  return {
    tone: 'error',
    title: problem.title,
    detail: detail === '' || detail === problem.title.trim() ? null : detail,
    showRequestId: true,
  }
}
