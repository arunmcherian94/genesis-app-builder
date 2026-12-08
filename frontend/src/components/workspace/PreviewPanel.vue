<script setup lang="ts">
import { ref } from 'vue'
import { RouterLink } from 'vue-router'
import { RefreshCwIcon } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import type { PreviewState } from '@/composables/usePreview'

defineProps<{
  state: PreviewState
  /** The pass request's problem detail, shown in the `error` state. */
  errorDetail: string | null
  /** The project's sub-account name, or null when unknown. */
  locationName: string | null
}>()

const emit = defineEmits<{ refresh: [] }>()

// The iframe Sandpack runs in. It stays in the page in every state (hidden with v-show, never
// removed): the preview logic needs the element, and a stopped sandbox leaves its last page in it.
const iframe = ref<HTMLIFrameElement | null>(null)
// Lets the parent hand the element to usePreview.
defineExpose({ iframe })
</script>

<template>
  <div class="flex h-full flex-col">
    <div class="flex h-10 shrink-0 items-center gap-2 border-b px-3">
      <span class="shrink-0 text-sm font-medium">Preview</span>
      <!-- The top bar names the sub-account too; on narrow panels this copy would squeeze "Preview". -->
      <span v-if="locationName" class="hidden truncate text-xs text-muted-foreground xl:inline">
        {{ locationName }}
      </span>
      <Button
        variant="ghost"
        size="sm"
        class="ml-auto"
        :disabled="state === 'empty' || state === 'reconnect'"
        @click="emit('refresh')"
      >
        <RefreshCwIcon class="size-4" aria-hidden="true" />
        Refresh
      </Button>
    </div>
    <div class="relative min-h-0 flex-1">
      <iframe
        v-show="state === 'ready'"
        ref="iframe"
        title="App preview"
        class="size-full border-0 bg-background"
      />
      <div
        v-if="state !== 'ready'"
        class="absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground"
      >
        <template v-if="state === 'empty'">
          <p>Your app appears here after the first run</p>
        </template>
        <template v-else-if="state === 'reconnect'">
          <p>This project's sub-account needs to be reconnected</p>
          <Button as-child size="sm" variant="outline">
            <RouterLink to="/dashboard">Go to the dashboard</RouterLink>
          </Button>
        </template>
        <template v-else-if="state === 'loading'">
          <p role="status">Starting the preview...</p>
        </template>
        <template v-else-if="state === 'expired'">
          <p>Preview session expired</p>
          <Button size="sm" @click="emit('refresh')">Refresh</Button>
        </template>
        <template v-else>
          <p role="alert" class="text-destructive">
            {{ errorDetail ?? 'Could not start the preview.' }}
          </p>
          <Button size="sm" variant="outline" @click="emit('refresh')">Retry</Button>
        </template>
      </div>
    </div>
  </div>
</template>
