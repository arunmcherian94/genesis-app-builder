<script setup lang="ts">
import { computed } from 'vue'
import { CheckIcon } from '@lucide/vue'
import type { StageName } from '@/composables/useGeneration'
import { formatElapsed } from './format'
import { stageList } from './stages'

const props = defineProps<{
  stage: StageName | null
  round: number
  elapsedMs: number
  running: boolean
}>()

const stages = computed(() => stageList(props.stage))
const currentIndex = computed(() => (props.stage ? stages.value.indexOf(props.stage) : -1))

function stateOf(i: number): 'done' | 'current' | 'todo' {
  if (i < currentIndex.value) return 'done'
  if (i === currentIndex.value) return props.running ? 'current' : 'done'
  return 'todo'
}
</script>

<template>
  <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs" aria-label="Run progress">
    <ol class="flex flex-wrap items-center gap-x-3 gap-y-1">
      <li
        v-for="(s, i) in stages"
        :key="s"
        class="flex items-center gap-1 capitalize"
        :class="
          stateOf(i) === 'current'
            ? 'font-medium text-foreground'
            : stateOf(i) === 'done'
              ? 'text-muted-foreground'
              : 'text-muted-foreground/60'
        "
        :aria-current="stateOf(i) === 'current' ? 'step' : undefined"
      >
        <CheckIcon v-if="stateOf(i) === 'done'" class="size-3" aria-hidden="true" />
        <span
          v-else
          class="size-1.5 rounded-full"
          :class="stateOf(i) === 'current' ? 'bg-primary' : 'bg-muted-foreground/40'"
          aria-hidden="true"
        />
        {{ s }}<template v-if="s === 'repairing' && round > 0"> (round {{ round }})</template>
      </li>
    </ol>
    <span class="ml-auto tabular-nums text-muted-foreground">{{ formatElapsed(elapsedMs) }}</span>
  </div>
</template>
