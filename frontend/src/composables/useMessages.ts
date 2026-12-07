import { computed, onScopeDispose, readonly, ref, watch } from 'vue'
import {
  collection,
  limit,
  onSnapshot,
  orderBy,
  query,
  where,
  type Unsubscribe,
} from 'firebase/firestore'
import { useAuth } from '@/composables/useAuth'
import type { GenerationRecord, GenerationRecordStatus } from '@/composables/useGeneration'
import { chatHistoryLimit } from '@/config'
import { db } from '@/lib/firebase'

export type MessageRole = 'user' | 'assistant'
export type MessageKind = 'prompt' | 'summary' | 'refusal' | 'error'

export interface MessageItem {
  id: string
  role: MessageRole
  kind: MessageKind
  text: string
  generationId: string | null
  createdAt: Date | null
  /** The run record this message belongs to (joined by generationId), or null. */
  generation: GenerationRecord | null
}

const STATUSES: readonly string[] = [
  'generating',
  'validating',
  'repairing',
  'saving',
  'completed',
  'partial',
  'failed',
  'refused',
]
const KINDS: readonly string[] = ['prompt', 'summary', 'refusal', 'error']

function toDate(v: unknown): Date | null {
  const fn = (v as { toDate?: unknown } | null)?.toDate
  return typeof fn === 'function' ? (fn.call(v) as Date) : null
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

function list<T>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : []
}

/** A generation document as a fresh GenerationRecord (new object every snapshot). */
export function toGenerationRecord(id: string, data: Record<string, unknown>): GenerationRecord {
  const err = data.error as { type?: unknown; title?: unknown; detail?: unknown } | null
  return {
    id,
    status: (STATUSES.includes(data.status as string)
      ? data.status
      : 'failed') as GenerationRecordStatus,
    stage: (typeof data.stage === 'string'
      ? data.stage
      : 'generating') as GenerationRecord['stage'],
    plan:
      typeof data.plan === 'object' && data.plan !== null
        ? (data.plan as GenerationRecord['plan'])
        : null,
    filesDone: strings(data.filesDone),
    currentFile: typeof data.currentFile === 'string' ? data.currentFile : null,
    changedFiles: list<GenerationRecord['changedFiles'][number]>(data.changedFiles),
    scopes: strings(data.scopes),
    failures: list<GenerationRecord['failures'][number]>(data.failures),
    summary: typeof data.summary === 'string' ? data.summary : null,
    error:
      err && typeof err === 'object'
        ? {
            type: typeof err.type === 'string' ? err.type : '',
            title: typeof err.title === 'string' ? err.title : '',
            detail: typeof err.detail === 'string' ? err.detail : '',
          }
        : null,
    createdAt: toDate(data.createdAt),
  }
}

/**
 * Chat history and run records for one project: two live listeners (latest messages, latest
 * generation records). `messages` is oldest first, at most chatHistoryLimit; `hasMore` says
 * older ones exist.
 */
export function useMessages(projectId: string) {
  const { user } = useAuth()
  const rawMessages = ref<Omit<MessageItem, 'generation'>[]>([])
  const hasMore = ref(false)
  const generations = ref<GenerationRecord[]>([]) // newest first
  const loading = ref(true)
  const error = ref<string | null>(null)
  let unsubs: Unsubscribe[] = []
  let messagesLoaded = false
  let generationsLoaded = false

  function stop() {
    unsubs.forEach((u) => u())
    unsubs = []
  }

  function markLoaded() {
    loading.value = !(messagesLoaded && generationsLoaded)
  }

  function onFail() {
    // Never show the raw Firestore message.
    error.value = 'Could not load the chat.'
    loading.value = false
  }

  function subscribe(uid: string | null) {
    stop()
    rawMessages.value = []
    generations.value = []
    hasMore.value = false
    error.value = null
    messagesLoaded = generationsLoaded = false
    if (!uid) {
      loading.value = false
      return
    }
    loading.value = true
    const base = `projects/${projectId}`
    const mq = query(
      collection(db, `${base}/messages`),
      where('ownerId', '==', uid),
      orderBy('createdAt', 'desc'),
      limit(chatHistoryLimit + 1),
    )
    const gq = query(
      collection(db, `${base}/generations`),
      where('ownerId', '==', uid),
      orderBy('createdAt', 'desc'),
      limit(chatHistoryLimit),
    )
    unsubs.push(
      onSnapshot(
        mq,
        (snap) => {
          hasMore.value = snap.docs.length > chatHistoryLimit
          rawMessages.value = snap.docs
            .slice(0, chatHistoryLimit)
            .map((d) => {
              const data = d.data()
              return {
                id: d.id,
                role: (data.role === 'assistant' ? 'assistant' : 'user') as MessageRole,
                kind: (KINDS.includes(data.kind) ? data.kind : 'prompt') as MessageKind,
                text: typeof data.text === 'string' ? data.text : '',
                generationId: typeof data.generationId === 'string' ? data.generationId : null,
                createdAt: toDate(data.createdAt),
              }
            })
            .reverse()
          messagesLoaded = true
          error.value = null
          markLoaded()
        },
        onFail,
      ),
      onSnapshot(
        gq,
        (snap) => {
          generations.value = snap.docs.map((d) => toGenerationRecord(d.id, d.data()))
          generationsLoaded = true
          markLoaded()
        },
        onFail,
      ),
    )
  }

  watch(() => user.value?.uid ?? null, subscribe, { immediate: true })

  function retry() {
    subscribe(user.value?.uid ?? null)
  }

  onScopeDispose(stop)

  const generationsById = computed(() => new Map(generations.value.map((g) => [g.id, g])))
  const latestGeneration = computed<GenerationRecord | null>(() => generations.value[0] ?? null)
  const messages = computed<MessageItem[]>(() =>
    rawMessages.value.map((m) => ({
      ...m,
      generation: m.generationId ? (generationsById.value.get(m.generationId) ?? null) : null,
    })),
  )

  return {
    messages,
    hasMore: readonly(hasMore),
    generationsById,
    latestGeneration,
    loading,
    error,
    retry,
  }
}
