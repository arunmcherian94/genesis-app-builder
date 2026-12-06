<script setup lang="ts">
import { onMounted } from 'vue'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { useHealth } from '@/composables/useHealth'

const { state, error, refresh } = useHealth()

onMounted(refresh)
</script>

<template>
  <main class="mx-auto flex min-h-screen max-w-md items-center p-6">
    <Card class="w-full">
      <CardHeader>
        <CardTitle class="text-2xl">Genesis</CardTitle>
        <CardDescription>AI app builder for HighLevel apps</CardDescription>
      </CardHeader>
      <CardContent class="flex items-center gap-3" aria-live="polite">
        <span class="text-muted-foreground">health:</span>
        <Badge v-if="state === 'ok'" data-testid="health">ok</Badge>
        <Badge v-else-if="state === 'loading'" variant="secondary" data-testid="health">
          loading
        </Badge>
        <Badge v-else variant="destructive" data-testid="health">error</Badge>
      </CardContent>
      <CardContent v-if="state === 'error'" role="alert" class="text-destructive text-sm">
        {{ error }}
      </CardContent>
    </Card>
  </main>
</template>
