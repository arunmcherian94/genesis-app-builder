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
      <template v-if="examplePrompt !== null">
        <p class="mt-2 text-xs font-medium text-muted-foreground">Try instead</p>
        <!-- One line: whitespace-pre-wrap would show the template's own line breaks. -->
        <!-- prettier-ignore -->
        <blockquote class="mt-1 border-l-2 pl-2 whitespace-pre-wrap text-foreground">{{ examplePrompt }}</blockquote>
        <Button class="mt-2" size="sm" variant="outline" @click="emit('use-prompt', examplePrompt)">
          Use this prompt
        </Button>
      </template>
    </AlertDescription>
  </Alert>
</template>
