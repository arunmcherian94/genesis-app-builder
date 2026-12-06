<script setup lang="ts">
import { RouterLink } from 'vue-router'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
</script>

<template>
  <main class="mx-auto flex min-h-screen max-w-md items-center p-6">
    <Card class="w-full">
      <CardHeader>
        <CardTitle class="text-2xl">Page not found</CardTitle>
      </CardHeader>
      <CardContent>
        <RouterLink to="/dashboard" class="text-primary underline underline-offset-4">
          Go to the dashboard
        </RouterLink>
      </CardContent>
    </Card>
  </main>
</template>
