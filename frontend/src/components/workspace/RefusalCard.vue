<script setup lang="ts">
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'

defineProps<{ reason: string | null; examplePrompt: string | null }>()
const emit = defineEmits<{ 'use-prompt': [prompt: string] }>()
</script>

<template>
  <Alert>
    <AlertTitle>Can't build that here</AlertTitle>
    <AlertDescription>
      <p v-if="reason" class="whitespace-pre-wrap">{{ reason }}</p>
      <Button
        v-if="examplePrompt !== null"
        class="mt-2"
        size="sm"
        variant="outline"
        @click="emit('use-prompt', examplePrompt)"
      >
        Use this prompt
      </Button>
    </AlertDescription>
  </Alert>
</template>
