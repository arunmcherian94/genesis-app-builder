<script setup lang="ts">
import { computed } from 'vue'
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
        class="h-auto whitespace-normal py-1 text-left"
        :disabled="running"
        @click="prompt = t"
      >
        {{ t }}
      </Button>
    </div>
    <Textarea
      v-model="prompt"
      rows="3"
      placeholder="Describe the app, or what to change"
      aria-label="Prompt"
      :disabled="running"
      @keydown.enter.ctrl.prevent="submit"
      @keydown.enter.meta.prevent="submit"
    />
    <div class="flex items-center justify-between gap-2">
      <p v-if="dirty" class="text-xs text-muted-foreground">{{ UNSAVED_HINT }}</p>
      <span v-else />
      <Button type="submit" size="sm" :disabled="!canSend">
        {{ running ? 'Working...' : 'Send' }}
      </Button>
    </div>
  </form>
</template>
