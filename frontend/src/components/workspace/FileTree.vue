<script setup lang="ts">
import { computed } from 'vue'
import { FileIcon, FolderIcon, LoaderCircleIcon, LockIcon } from '@lucide/vue'
import { buildTree, flattenTree } from './fileTree'

const props = defineProps<{
  paths: readonly string[]
  activePath: string | null
  /** Paths with unsaved edits. */
  dirty: ReadonlySet<string>
  /** Paths being streamed right now. */
  streaming: ReadonlySet<string>
  /** Paths the user may not edit (server-managed files). */
  readOnly: ReadonlySet<string>
}>()
const emit = defineEmits<{ open: [path: string] }>()

// Folders are always open: the projects are small.
const rows = computed(() => flattenTree(buildTree(props.paths)))
</script>

<template>
  <ul class="space-y-0.5 py-1 text-sm" aria-label="Files">
    <li v-for="{ node, depth } in rows" :key="`${node.kind}:${node.path}`">
      <div
        v-if="node.kind === 'folder'"
        class="flex items-center gap-1.5 px-2 py-1 text-muted-foreground"
        :style="{ paddingLeft: `${depth * 12 + 8}px` }"
      >
        <FolderIcon class="size-4 shrink-0" aria-hidden="true" />
        <span class="truncate">{{ node.name }}</span>
      </div>
      <button
        v-else
        type="button"
        class="flex w-full items-center gap-1.5 rounded-sm px-2 py-1 text-left hover:bg-muted"
        :class="activePath === node.path ? 'bg-muted font-medium' : ''"
        :style="{ paddingLeft: `${depth * 12 + 8}px` }"
        :aria-current="activePath === node.path ? 'true' : undefined"
        @click="emit('open', node.path)"
      >
        <FileIcon class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span class="truncate">{{ node.name }}</span>
        <LoaderCircleIcon
          v-if="streaming.has(node.path)"
          class="ml-auto size-3.5 shrink-0 animate-spin text-primary"
          aria-label="Streaming"
        />
        <LockIcon
          v-else-if="readOnly.has(node.path)"
          class="ml-auto size-3.5 shrink-0 text-muted-foreground"
          aria-label="Read-only"
        />
        <span
          v-if="dirty.has(node.path)"
          class="size-2 shrink-0 rounded-full bg-primary"
          :class="streaming.has(node.path) || readOnly.has(node.path) ? '' : 'ml-auto'"
          role="img"
          aria-label="Unsaved changes"
        />
      </button>
    </li>
  </ul>
</template>
