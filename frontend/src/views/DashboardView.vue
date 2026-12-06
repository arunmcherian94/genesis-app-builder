<script setup lang="ts">
import { onMounted } from 'vue'
import { useRouter } from 'vue-router'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { useAuth } from '@/composables/useAuth'
import { useMe } from '@/composables/useMe'

const { user, signOut } = useAuth()
const { data: me, loading, error, load } = useMe()
const router = useRouter()

onMounted(load)

async function onSignOut() {
  await signOut()
  await router.replace('/login')
}
</script>

<template>
  <div class="min-h-screen">
    <header class="flex items-center justify-between border-b px-6 py-3">
      <span class="text-lg font-semibold">Genesis</span>
      <div class="flex items-center gap-3">
        <span class="text-muted-foreground text-sm">{{ user?.email }}</span>
        <Button variant="outline" size="sm" @click="onSignOut">Sign out</Button>
      </div>
    </header>

    <main class="mx-auto flex max-w-2xl flex-col gap-6 p-6">
      <div aria-live="polite">
        <p v-if="loading" class="text-muted-foreground">Loading your account...</p>
        <p v-else-if="me">Signed in as {{ me.email }}</p>
        <Alert v-else-if="error" variant="destructive" role="alert">
          <AlertTitle>{{ error.title }}</AlertTitle>
          <AlertDescription>
            <span v-if="error.requestId">Request ID: {{ error.requestId }}</span>
          </AlertDescription>
        </Alert>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>No projects yet</CardTitle>
          <CardDescription>Projects you create will show up here.</CardDescription>
        </CardHeader>
        <CardContent />
      </Card>
    </main>
  </div>
</template>
