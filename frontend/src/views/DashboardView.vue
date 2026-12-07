<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import ConnectionsCard from '@/components/connections/ConnectionsCard.vue'
import ProjectsCard from '@/components/projects/ProjectsCard.vue'
import { friendlyAuthError, useAuth } from '@/composables/useAuth'
import { useAuthRedirect } from '@/composables/useAuthRedirect'
import { useLocations } from '@/composables/useLocations'
import { useMe } from '@/composables/useMe'

const { user, signOut } = useAuth()
// One Firestore listener on the sub-accounts, shared by both cards.
const {
  locations,
  loading: locationsLoading,
  error: locationsError,
  retry: retryLocations,
} = useLocations()
const { data: me, loading, error, load } = useMe()

// Leaving the dashboard is handled by this watcher: it fires on our own sign-out too.
useAuthRedirect()

const signingOut = ref(false)
const signOutError = ref<string | null>(null)

onMounted(load)

async function onSignOut() {
  signingOut.value = true
  signOutError.value = null
  try {
    await signOut()
  } catch (e) {
    signOutError.value = e instanceof Error ? e.message : friendlyAuthError(e)
  } finally {
    signingOut.value = false
  }
}
</script>

<template>
  <div class="min-h-screen">
    <header class="flex items-center justify-between gap-3 border-b px-4 py-3 sm:px-6">
      <span class="text-lg font-semibold">Genesis</span>
      <div class="flex min-w-0 items-center gap-3">
        <!-- Hidden on narrow screens (the page body says "Signed in as …"); truncated otherwise. -->
        <span class="text-muted-foreground hidden max-w-64 truncate text-sm sm:inline">{{
          user?.email
        }}</span>
        <Button variant="outline" size="sm" :disabled="signingOut" @click="onSignOut">
          Sign out
        </Button>
      </div>
    </header>

    <main class="mx-auto flex max-w-2xl flex-col gap-6 p-6">
      <Alert v-if="signOutError" variant="destructive" role="alert">
        <AlertDescription>{{ signOutError }}</AlertDescription>
      </Alert>

      <div aria-live="polite">
        <p v-if="loading" class="text-muted-foreground">Loading your account...</p>
        <p v-else-if="me">Signed in as {{ me.email }}</p>
        <Alert v-else-if="error" variant="destructive" role="alert">
          <AlertTitle>{{ error.title }}</AlertTitle>
          <AlertDescription>
            <p v-if="error.detail">{{ error.detail }}</p>
            <p v-if="error.requestId">Request ID: {{ error.requestId }}</p>
            <Button variant="outline" size="sm" class="mt-2" @click="load">Try again</Button>
          </AlertDescription>
        </Alert>
      </div>

      <ConnectionsCard
        :locations="locations"
        :loading="locationsLoading"
        :error="locationsError"
        @retry="retryLocations"
      />

      <ProjectsCard
        :locations="locations"
        :locations-loading="locationsLoading"
        :locations-error="locationsError"
      />
    </main>
  </div>
</template>
