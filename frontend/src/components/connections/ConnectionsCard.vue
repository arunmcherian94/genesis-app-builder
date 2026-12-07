<script setup lang="ts">
import { computed, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { connectedMessage, readCallbackResult, useConnect } from '@/composables/useConnect'
import type { ConnectedLocation } from '@/composables/useLocations'

// The dashboard owns the single locations listener and passes its state in.
const props = defineProps<{
  locations: readonly ConnectedLocation[]
  loading: boolean
  error: string | null
}>()
const emit = defineEmits<{ retry: [] }>()
const { connect, pending, error: connectError } = useConnect()

// Read once when the card appears; this also removes the params from the URL.
const result = ref(readCallbackResult(useRoute(), useRouter()))

// Named only for a sub-account that is really in the list, so a crafted link shows nothing.
const successMessage = computed(() =>
  connectedMessage(result.value, props.locations, props.loading),
)
</script>

<template>
  <Card>
    <CardHeader>
      <CardTitle>Connected sub-accounts</CardTitle>
      <CardDescription>HighLevel sub-accounts your projects can use.</CardDescription>
    </CardHeader>
    <CardContent class="flex flex-col gap-4">
      <Alert v-if="result?.type === 'error'" variant="destructive" role="alert">
        <AlertDescription>{{ result.message }}</AlertDescription>
      </Alert>
      <Alert v-else-if="successMessage" role="status">
        <AlertDescription>{{ successMessage }}</AlertDescription>
      </Alert>
      <Alert v-if="connectError" variant="destructive" role="alert">
        <AlertDescription>{{ connectError }}</AlertDescription>
      </Alert>

      <p v-if="loading" class="text-muted-foreground text-sm" role="status">
        Loading sub-accounts...
      </p>
      <Alert v-else-if="error" variant="destructive" role="alert">
        <AlertDescription class="flex flex-wrap items-center gap-3">
          {{ error }}
          <Button size="sm" variant="outline" @click="emit('retry')">Try again</Button>
        </AlertDescription>
      </Alert>
      <div v-else-if="locations.length === 0">
        <p class="font-medium">Not connected</p>
        <p class="text-muted-foreground text-sm">
          Connect a HighLevel sub-account to let your apps read its contacts, conversations and
          calendars.
        </p>
      </div>
      <ul v-else class="flex flex-col gap-3" aria-label="Connected sub-accounts">
        <li
          v-for="l in locations"
          :key="l.locationId"
          class="flex items-center justify-between gap-3"
        >
          <div class="min-w-0">
            <p v-if="l.locationName" class="truncate font-medium">{{ l.locationName }}</p>
            <p v-else class="text-muted-foreground truncate text-sm">
              {{ l.locationId }} (name unavailable)
            </p>
            <p v-if="l.status !== 'connected'" class="text-muted-foreground text-xs">
              Connect it again to fix
            </p>
          </div>
          <Badge :variant="l.status === 'connected' ? 'default' : 'destructive'">
            {{ l.status === 'connected' ? 'Connected' : 'Needs reconnect' }}
          </Badge>
        </li>
      </ul>

      <div class="flex flex-col items-start gap-2">
        <Button
          :disabled="pending"
          :aria-busy="pending"
          aria-describedby="connect-hint"
          @click="connect"
        >
          {{ pending ? 'Opening HighLevel...' : 'Connect a sub-account' }}
        </Button>
        <!-- HighLevel refuses non-admins on its own page and never redirects back, so say it here. -->
        <p id="connect-hint" class="text-muted-foreground text-xs">
          You'll need to be an admin of the sub-account (or its agency) in HighLevel.
        </p>
      </div>
    </CardContent>
  </Card>
</template>
