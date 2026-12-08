<script setup lang="ts">
import { computed } from 'vue'
import { RouterLink } from 'vue-router'
import { ArrowLeftIcon } from '@lucide/vue'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'

const emit = defineEmits<{ 'open-snapshots': [] }>()

const props = defineProps<{
  projectName: string
  /** The sub-account's name, or null when it is not among the connected ones. */
  locationName: string | null
  locationStatus: 'connected' | 'needs_reconnect' | null
}>()

// Same wording as the dashboard's project badge (see projects/projectBadge.ts).
const badge = computed(() => {
  if (props.locationStatus === null || props.locationName === null) {
    return { label: 'Unknown sub-account', variant: 'secondary' as const }
  }
  return props.locationStatus === 'connected'
    ? { label: props.locationName, variant: 'secondary' as const }
    : { label: `${props.locationName}: needs reconnect`, variant: 'destructive' as const }
})
</script>

<template>
  <header class="flex h-12 shrink-0 items-center gap-3 border-b bg-background px-4">
    <RouterLink
      to="/dashboard"
      class="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
    >
      <ArrowLeftIcon class="size-4" aria-hidden="true" />
      Dashboard
    </RouterLink>
    <span class="text-muted-foreground" aria-hidden="true">/</span>
    <h1 class="truncate text-sm font-medium">{{ projectName }}</h1>
    <Badge :variant="badge.variant" class="ml-auto">{{ badge.label }}</Badge>
    <Button size="sm" variant="outline" @click="emit('open-snapshots')">Snapshots</Button>
  </header>
</template>
