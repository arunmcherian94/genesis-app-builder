<script setup lang="ts">
import { computed, useTemplateRef } from 'vue'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { STARTER_TEMPLATES } from '@/config'
import { UNSAVED_HINT } from './chatRun'

const props = defineProps<{
  running: boolean
  /** Unsaved edits exist: a run would build on text the server does not have. */
  dirty: boolean
  /** The project has no files yet: offer the starter prompts. */
  empty: boolean
}>()
const emit = defineEmits<{ send: [prompt: string] }>()
const prompt = defineModel<string>({ default: '' })

const canSend = computed(() => !props.running && !props.dirty && prompt.value.trim() !== '')

function submit() {
  if (canSend.value) emit('send', prompt.value.trim())
}

// Enter sends; Shift+Enter adds a new line. While an input method (IME) is composing a word,
// Enter confirms the word, so it must not send.
function onEnter(e: KeyboardEvent) {
  if (e.shiftKey || e.isComposing) return
  e.preventDefault()
  submit()
}

const textarea = useTemplateRef<InstanceType<typeof Textarea>>('textarea')
/** Puts the cursor in the prompt box (after "Use this prompt", or a refused send). */
function focus() {
  const el = (textarea.value?.$el as HTMLTextAreaElement | undefined) ?? null
  el?.focus()
}
defineExpose({ focus })
</script>

<template>
  <form class="flex flex-col gap-2" @submit.prevent="submit">
    <div v-if="empty" class="flex flex-wrap gap-2">
      <Button
        v-for="t in STARTER_TEMPLATES"
        :key="t"
        type="button"
        size="xs"
        variant="outline"
        class="h-auto max-w-full whitespace-normal py-1 text-left"
        :disabled="running"
        @click="prompt = t"
      >
        {{ t }}
      </Button>
    </div>
    <Textarea
      ref="textarea"
      v-model="prompt"
      rows="3"
      placeholder="Describe the app, or what to change"
      aria-label="Prompt"
      :disabled="running"
      @keydown.enter="onEnter"
    />
    <div class="flex items-center justify-between gap-2">
      <p v-if="dirty" class="text-xs text-muted-foreground">{{ UNSAVED_HINT }}</p>
      <p v-else class="text-xs text-muted-foreground">Enter to send, Shift+Enter for a new line</p>
      <Button type="submit" size="sm" :disabled="!canSend">
        {{ running ? 'Working...' : 'Send' }}
      </Button>
    </div>
  </form>
</template>
