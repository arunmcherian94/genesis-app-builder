<script setup lang="ts">
import type { RunSummary } from '@/composables/useGeneration'
import SummaryCard from './SummaryCard.vue'

defineProps<{
  role: 'user' | 'assistant'
  kind: 'prompt' | 'summary' | 'refusal' | 'error'
  text: string
  /** The run record's summary, when a summary message was joined to its run. */
  summary: RunSummary | null
}>()
</script>

<template>
  <div v-if="role === 'user'" class="flex justify-end">
    <p
      class="max-w-[85%] whitespace-pre-wrap rounded-lg bg-primary px-3 py-2 text-sm text-primary-foreground"
    >
      {{ text }}
    </p>
  </div>
  <div v-else class="flex justify-start">
    <div class="max-w-[95%] text-sm">
      <SummaryCard v-if="kind === 'summary' && summary" :summary="summary" />
      <p
        v-else
        class="whitespace-pre-wrap"
        :class="
          kind === 'error' ? 'text-destructive' : kind === 'refusal' ? 'text-muted-foreground' : ''
        "
      >
        {{ text }}
      </p>
    </div>
  </div>
</template>
