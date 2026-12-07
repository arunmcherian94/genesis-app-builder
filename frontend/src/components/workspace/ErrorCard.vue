<script setup lang="ts">
import { computed } from 'vue'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import type { RunProblem } from '@/composables/useGeneration'
import { retryButtonState } from './chatRun'

const props = defineProps<{
  problem: RunProblem
  canRetry: boolean
  retryInSeconds: number
  /** Unsaved edits exist: Retry is blocked like Send. */
  dirty: boolean
}>()
const emit = defineEmits<{ retry: [] }>()

const button = computed(() => retryButtonState(props.retryInSeconds, props.dirty))
</script>

<template>
  <Alert variant="destructive">
    <AlertTitle>{{ problem.title }}</AlertTitle>
    <AlertDescription>
      <p v-if="problem.detail" class="whitespace-pre-wrap">{{ problem.detail }}</p>
      <p v-if="problem.requestId" class="mt-1 text-xs text-muted-foreground">
        Request {{ problem.requestId }}
      </p>
      <div v-if="canRetry" class="mt-2 flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" :disabled="button.disabled" @click="emit('retry')">
          {{ button.label }}
        </Button>
        <span v-if="button.hint" class="text-xs text-muted-foreground">{{ button.hint }}</span>
      </div>
    </AlertDescription>
  </Alert>
</template>
