<script setup lang="ts">
import { Badge } from '@/components/ui/badge'
import { Card, CardContent } from '@/components/ui/card'
import type { RunSummary } from '@/composables/useGeneration'

defineProps<{ summary: RunSummary }>()
</script>

<template>
  <Card size="sm">
    <CardContent class="space-y-3 text-sm">
      <div class="flex items-center gap-2">
        <Badge
          class="capitalize"
          :variant="summary.status === 'completed' ? 'secondary' : 'destructive'"
        >
          {{ summary.status }}
        </Badge>
      </div>
      <p v-if="summary.summary" class="whitespace-pre-wrap">{{ summary.summary }}</p>
      <section v-if="summary.changedFiles.length">
        <h3 class="mb-1 text-xs font-medium text-muted-foreground">Changed files</h3>
        <ul class="space-y-0.5">
          <li v-for="f in summary.changedFiles" :key="f.path" class="flex items-center gap-2">
            <span class="font-mono text-xs">{{ f.path }}</span>
            <span class="text-xs text-muted-foreground">{{ f.change }}</span>
          </li>
        </ul>
      </section>
      <section v-if="summary.failures.length">
        <h3 class="mb-1 text-xs font-medium text-destructive">Problems left</h3>
        <ul class="space-y-0.5">
          <li v-for="(f, i) in summary.failures" :key="`${f.path}:${i}`">
            <span class="font-mono text-xs">{{ f.path }}</span>
            <span class="text-xs text-muted-foreground">: {{ f.message }}</span>
          </li>
        </ul>
      </section>
      <section v-if="summary.scopes.length">
        <h3 class="mb-1 text-xs font-medium text-muted-foreground">HighLevel scopes used</h3>
        <div class="flex flex-wrap gap-1">
          <Badge v-for="s in summary.scopes" :key="s" variant="outline" class="font-mono">
            {{ s }}
          </Badge>
        </div>
      </section>
    </CardContent>
  </Card>
</template>
