<script setup lang="ts">
import { ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useAuth } from '@/composables/useAuth'
import { DEFAULT_ROUTE, safeRedirect } from '@/router/guard'

// Firebase's minimum; shown as a hint on sign up.
const MIN_PASSWORD_LENGTH = 6

// Tells password managers whether to fill an existing password or offer a new one.
const AUTOCOMPLETE = { signin: 'current-password', signup: 'new-password' } as const

const { signIn, signUp } = useAuth()
const route = useRoute()
const router = useRouter()

const mode = ref<'signin' | 'signup'>('signin')
const email = ref('')
const password = ref('')
const pending = ref(false)
const errorMessage = ref<string | null>(null)

function onModeChange() {
  errorMessage.value = null
}

async function submit() {
  pending.value = true
  errorMessage.value = null
  try {
    if (mode.value === 'signin') await signIn(email.value, password.value)
    else await signUp(email.value, password.value)
    await router.replace(safeRedirect(route.query.redirect) ?? DEFAULT_ROUTE)
  } catch (e) {
    errorMessage.value = e instanceof Error ? e.message : 'Something went wrong, please try again'
  } finally {
    pending.value = false
  }
}
</script>

<template>
  <main class="mx-auto flex min-h-screen max-w-md items-center p-6">
    <Card class="w-full">
      <CardHeader>
        <CardTitle class="text-2xl">Genesis</CardTitle>
        <CardDescription>AI app builder for HighLevel apps</CardDescription>
      </CardHeader>
      <CardContent>
        <Tabs v-model="mode" @update:model-value="onModeChange">
          <TabsList class="grid w-full grid-cols-2">
            <TabsTrigger value="signin">Sign in</TabsTrigger>
            <TabsTrigger value="signup">Sign up</TabsTrigger>
          </TabsList>

          <form class="mt-4 flex flex-col gap-4" @submit.prevent="submit">
            <div class="flex flex-col gap-2">
              <Label for="email">Email</Label>
              <Input
                id="email"
                v-model="email"
                type="email"
                autocomplete="email"
                required
                :disabled="pending"
              />
            </div>
            <div class="flex flex-col gap-2">
              <Label for="password">Password</Label>
              <Input
                id="password"
                v-model="password"
                type="password"
                :autocomplete="AUTOCOMPLETE[mode]"
                :minlength="mode === 'signup' ? MIN_PASSWORD_LENGTH : undefined"
                required
                :disabled="pending"
              />
              <TabsContent value="signup" class="mt-0">
                <p class="text-muted-foreground text-sm">
                  At least {{ MIN_PASSWORD_LENGTH }} characters.
                </p>
              </TabsContent>
            </div>

            <Alert v-if="errorMessage" variant="destructive" role="alert">
              <AlertDescription>{{ errorMessage }}</AlertDescription>
            </Alert>

            <Button type="submit" :disabled="pending">
              {{ mode === 'signin' ? 'Sign in' : 'Create account' }}
            </Button>
          </form>
        </Tabs>
      </CardContent>
    </Card>
  </main>
</template>
