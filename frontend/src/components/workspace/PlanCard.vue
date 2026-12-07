<script setup lang="ts">
import { CheckIcon, CircleIcon } from '@lucide/vue'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import type { components } from '@/generated/api'
import { splitPlanFile } from './chatRun'

defineProps<{
  plan: components['schemas']['GenerationPlan'] | null
  noPlan: boolean
  filesDone: ReadonlySet<string>
}>()
</script>

<template>
  <Card size="sm">
    <CardHeader>
      <CardTitle>Plan</CardTitle>
    </CardHeader>
    <CardContent class="space-y-3 text-sm">
      <p v-if="noPlan" class="text-muted-foreground">No plan provided</p>
      <template v-else-if="plan">
        <section v-if="plan.steps.length">
          <h3 class="mb-1 text-xs font-medium text-muted-foreground">Steps</h3>
          <ul class="list-disc space-y-0.5 pl-4">
            <li v-for="(s, i) in plan.steps" :key="`${i}:${s}`">{{ s }}</li>
          </ul>
        </section>
        <section v-if="plan.files.length">
          <h3 class="mb-1 text-xs font-medium text-muted-foreground">Files</h3>
          <ul class="space-y-0.5">
            <li v-for="(f, i) in plan.files" :key="`${i}:${f}`" class="flex items-start gap-1.5">
              <CheckIcon
                v-if="filesDone.has(splitPlanFile(f).path)"
                class="mt-0.5 size-3.5 shrink-0 text-primary"
                aria-label="Done"
              />
              <CircleIcon
                v-else
                class="mt-0.5 size-3.5 shrink-0 text-muted-foreground/50"
                aria-hidden="true"
              />
              <span>
                <span class="font-mono text-xs">{{ splitPlanFile(f).path }}</span>
                <span v-if="splitPlanFile(f).note" class="ml-1.5 text-muted-foreground">
                  {{ splitPlanFile(f).note }}</span
                >
              </span>
            </li>
          </ul>
        </section>
        <section v-if="plan.apis.length">
          <h3 class="mb-1 text-xs font-medium text-muted-foreground">APIs</h3>
          <ul class="list-disc space-y-0.5 pl-4">
            <li v-for="(a, i) in plan.apis" :key="`${i}:${a}`" class="font-mono text-xs">
              {{ a }}
            </li>
          </ul>
        </section>
        <section v-if="plan.assumptions.length">
          <h3 class="mb-1 text-xs font-medium text-muted-foreground">Assumptions</h3>
          <ul class="list-disc space-y-0.5 pl-4">
            <li v-for="(a, i) in plan.assumptions" :key="`${i}:${a}`">{{ a }}</li>
          </ul>
        </section>
      </template>
    </CardContent>
  </Card>
</template>
