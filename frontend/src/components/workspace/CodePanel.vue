<script setup lang="ts">
import { computed } from 'vue'
import { LockIcon, XIcon } from '@lucide/vue'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import type { EditorNotice } from './chatRun'
import FileTree from './FileTree.vue'
import MonacoEditor from './MonacoEditor.vue'

const props = defineProps<{
  paths: readonly string[]
  openTabs: readonly string[]
  activeTab: string | null
  content: string
  dirty: ReadonlySet<string>
  streaming: ReadonlySet<string>
  readOnly: ReadonlySet<string>
  saving: boolean
  saveError: string | null
  /** Shown while a run is going (what the editor shows and why it's locked). */
  notice: EditorNotice | null
}>()
const emit = defineEmits<{
  open: [path: string]
  close: [path: string]
  change: [text: string]
  save: []
  discard: []
}>()

const activeDirty = computed(() => props.activeTab !== null && props.dirty.has(props.activeTab))
const activeReadOnly = computed(
  () => props.activeTab !== null && props.readOnly.has(props.activeTab),
)
const activeStreaming = computed(
  () => props.activeTab !== null && props.streaming.has(props.activeTab),
)
const canSave = computed(() => activeDirty.value && !activeReadOnly.value && !props.saving)
</script>

<template>
  <div v-if="paths.length === 0" class="flex h-full items-center justify-center p-6 text-center">
    <p class="text-sm text-muted-foreground">No files yet. Describe an app in the chat.</p>
  </div>
  <div v-else class="flex h-full min-w-0">
    <nav class="w-44 shrink-0 overflow-y-auto border-r" aria-label="File tree">
      <FileTree
        :paths="paths"
        :active-path="activeTab"
        :dirty="dirty"
        :streaming="streaming"
        :read-only="readOnly"
        @open="emit('open', $event)"
      />
    </nav>
    <div class="flex min-w-0 flex-1 flex-col">
      <div class="flex shrink-0 overflow-x-auto border-b" role="group" aria-label="Open files">
        <div
          v-for="tab in openTabs"
          :key="tab"
          class="flex shrink-0 items-center gap-1 border-r px-2 py-1.5 text-xs"
          :class="
            tab === activeTab ? 'bg-background font-medium' : 'bg-muted/40 text-muted-foreground'
          "
        >
          <button
            type="button"
            class="flex items-center gap-1"
            :aria-current="tab === activeTab ? 'true' : undefined"
            @click="emit('open', tab)"
          >
            <LockIcon v-if="readOnly.has(tab)" class="size-3" aria-hidden="true" />
            {{ tab }}
            <span
              v-if="dirty.has(tab)"
              class="size-1.5 rounded-full bg-primary"
              role="img"
              aria-label="Unsaved changes"
            />
          </button>
          <button
            type="button"
            class="rounded p-0.5 hover:bg-muted"
            :aria-label="`Close ${tab}`"
            @click="emit('close', tab)"
          >
            <XIcon class="size-3" aria-hidden="true" />
          </button>
        </div>
      </div>
      <div v-if="activeTab" class="flex shrink-0 items-center gap-2 border-b px-2 py-1 text-xs">
        <Button size="xs" :disabled="!canSave" @click="emit('save')">
          {{ saving ? 'Saving...' : 'Save' }}
        </Button>
        <Button v-if="activeDirty" size="xs" variant="ghost" @click="emit('discard')">
          Discard
        </Button>
        <span v-if="notice?.tone === 'info'" class="text-muted-foreground" role="status">
          {{ notice.text }}
        </span>
        <span v-else-if="activeReadOnly" class="text-muted-foreground">Read-only</span>
        <span v-if="saveError" class="text-destructive" role="alert">{{ saveError }}</span>
      </div>
      <Alert
        v-if="notice?.tone === 'warning'"
        variant="warning"
        class="shrink-0 rounded-none border-x-0 border-t-0"
        role="status"
      >
        <AlertDescription>{{ notice.text }}</AlertDescription>
      </Alert>
      <div class="min-h-0 flex-1">
        <MonacoEditor
          v-if="activeTab"
          :path="activeTab"
          :value="content"
          :read-only="activeReadOnly"
          :following="activeStreaming"
          @change="emit('change', $event)"
          @save="emit('save')"
        />
        <p v-else class="p-6 text-center text-sm text-muted-foreground">Pick a file to view it.</p>
      </div>
    </div>
  </div>
</template>
