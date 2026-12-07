<script setup lang="ts">
import { computed } from 'vue'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import type { RunProblem } from '@/composables/useGeneration'

const props = defineProps<{
  problem: RunProblem
  canRetry: boolean
  retryInSeconds: number | null
}>()
const emit = defineEmits<{ retry: [] }>()

const waiting = computed(() => props.retryInSeconds !== null && props.retryInSeconds > 0)
</script>

<template>
  <Alert variant="destructive">
    <AlertTitle>{{ problem.title }}</AlertTitle>
    <AlertDescription>
      <p v-if="problem.detail" class="whitespace-pre-wrap">{{ problem.detail }}</p>
      <p v-if="problem.requestId" class="mt-1 text-xs text-muted-foreground">
        Request {{ problem.requestId }}
      </p>
      <Button
        v-if="canRetry"
        class="mt-2"
        size="sm"
        variant="outline"
        :disabled="waiting"
        @click="emit('retry')"
      >
        {{ waiting ? `Retry in ${retryInSeconds}s` : 'Retry' }}
      </Button>
    </AlertDescription>
  </Alert>
</template>
