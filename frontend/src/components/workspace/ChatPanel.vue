<script setup lang="ts">
import { computed, nextTick, ref, useTemplateRef, watch } from 'vue'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import type { components } from '@/generated/api'
import type { RunOutcome, useGeneration } from '@/composables/useGeneration'
import type { MessageItem as Message } from '@/composables/useMessages'
import { chatHistoryLimit } from '@/config'
import {
  duplicateOutcomeMessageId,
  keepPromptAfterSend,
  runAnchorIndex,
  showLiveSummary,
  summaryFromRecord,
} from './chatRun'
import ErrorCard from './ErrorCard.vue'
import MessageItem from './MessageItem.vue'
import PlanCard from './PlanCard.vue'
import PromptBox from './PromptBox.vue'
import RefusalCard from './RefusalCard.vue'
import StageStepper from './StageStepper.vue'
import SummaryCard from './SummaryCard.vue'

type Schemas = components['schemas']

const props = defineProps<{
  messages: readonly Message[]
  hasMore: boolean
  loading: boolean
  error: string | null
  gen: ReturnType<typeof useGeneration>
  /** The project has no files yet. */
  noFiles: boolean
  /** Unsaved edits exist in the editor. */
  dirty: boolean
}>()
const emit = defineEmits<{ 'retry-load': [] }>()

const prompt = ref('')
const promptBox = useTemplateRef<InstanceType<typeof PromptBox>>('promptBox')
const scroller = useTemplateRef<HTMLDivElement>('scroller')

// useGeneration hands out deeply readonly state; the cards only read it, so the readonly
// wrapper is dropped at the type level (no copy).
const outcome = computed(() => props.gen.outcome.value as RunOutcome | null)
const plan = computed(() => props.gen.plan.value as Schemas['GenerationPlan'] | null)
const liveSummary = computed(() =>
  showLiveSummary(outcome.value, props.messages) ? outcome.value.event : null,
)
// The plan stays after the run ends (until the next send resets it).
const showPlan = computed(
  () => props.gen.isRunning.value || plan.value !== null || props.gen.noPlan.value,
)
// The saved refusal/error message of the run whose live card is showing (not drawn twice).
const hiddenMessageId = computed(() =>
  duplicateOutcomeMessageId(props.messages, outcome.value, props.gen.generationId.value),
)
// The run area sits before the run's own summary/refusal/error message, so the chat reads
// prompt → stepper + plan → result; while the run is going it goes last (-1).
const anchor = computed(() =>
  showPlan.value ? runAnchorIndex(props.messages, props.gen.generationId.value) : -1,
)

// "Use this prompt": fill the box and put the cursor there, so Enter sends it.
async function usePrompt(text: string) {
  prompt.value = text
  await nextTick()
  promptBox.value?.focus()
}

async function onSend(text: string) {
  prompt.value = ''
  await props.gen.send(text)
  // Refused before a run started (limit, run in progress, prompt rejected): nothing was saved,
  // so the prompt is not in the chat. Put it back in the box instead of losing it.
  if (keepPromptAfterSend(props.gen.outcome.value, props.gen.generationId.value) && prompt.value === '')
    prompt.value = text
}

// Like Send, Retry waits until unsaved edits are saved or discarded (the button is disabled too).
async function onRetry() {
  if (!props.dirty) await props.gen.retry()
}

// Keep the newest content in view as messages and run content arrive.
async function scrollToEnd() {
  await nextTick()
  const el = scroller.value
  if (el) el.scrollTop = el.scrollHeight
}
watch(
  [
    () => props.messages.length,
    () => props.gen.stage.value,
    plan,
    () => props.gen.filesDone.value.size,
    outcome,
  ],
  scrollToEnd,
  { flush: 'post' },
)
</script>

<template>
  <div class="flex h-full flex-col">
    <div ref="scroller" class="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
      <p v-if="loading" class="text-sm text-muted-foreground" role="status">Loading the chat...</p>
      <Alert v-else-if="error" variant="destructive" role="alert">
        <AlertDescription class="flex flex-wrap items-center gap-3">
          {{ error }}
          <Button size="sm" variant="outline" @click="emit('retry-load')">Try again</Button>
        </AlertDescription>
      </Alert>
      <template v-else>
        <p v-if="hasMore" class="text-center text-xs text-muted-foreground">
          Showing the latest {{ chatHistoryLimit }} messages
        </p>
        <template v-for="(m, i) in messages" :key="m.id">
          <template v-if="i === anchor">
            <StageStepper
              :stage="gen.stage.value"
              :round="gen.round.value"
              :elapsed-ms="gen.elapsedMs.value"
              :running="gen.isRunning.value"
            />
            <PlanCard :plan="plan" :no-plan="gen.noPlan.value" :files-done="gen.filesDone.value" />
          </template>
          <MessageItem
            v-if="m.id !== hiddenMessageId"
            :role="m.role"
            :kind="m.kind"
            :text="m.text"
            :summary="m.kind === 'summary' ? summaryFromRecord(m.generation) : null"
          />
        </template>
      </template>

      <template v-if="showPlan && anchor === -1">
        <StageStepper
          :stage="gen.stage.value"
          :round="gen.round.value"
          :elapsed-ms="gen.elapsedMs.value"
          :running="gen.isRunning.value"
        />
        <PlanCard :plan="plan" :no-plan="gen.noPlan.value" :files-done="gen.filesDone.value" />
      </template>
      <SummaryCard v-if="liveSummary" :summary="liveSummary" />
      <RefusalCard
        v-else-if="outcome?.kind === 'refused'"
        :reason="outcome.reason"
        :example-prompt="outcome.examplePrompt"
        @use-prompt="usePrompt"
      />
      <ErrorCard
        v-else-if="outcome?.kind === 'error'"
        :problem="outcome.problem"
        :can-retry="gen.canRetry.value"
        :retry-in-seconds="gen.retryInSeconds.value"
        :dirty="dirty"
        @retry="onRetry"
      />
    </div>
    <div class="shrink-0 border-t p-3">
      <PromptBox
        ref="promptBox"
        v-model="prompt"
        :running="gen.isRunning.value"
        :dirty="dirty"
        :empty="noFiles"
        @send="onSend"
      />
    </div>
  </div>
</template>
