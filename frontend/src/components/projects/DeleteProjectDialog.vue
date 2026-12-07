<script setup lang="ts">
import { watch } from 'vue'
import { Alert, AlertDescription } from '@/components/ui/alert'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import type { ProjectItem } from '@/composables/useProjects'
import { useProjectActions } from '@/composables/useProjectActions'

const props = defineProps<{ project: ProjectItem | null }>()
const open = defineModel<boolean>('open', { required: true })

const { remove, pending, error, clearError } = useProjectActions()

watch(open, (isOpen) => {
  if (isOpen) clearError()
})

async function onDelete() {
  if (!props.project) return
  const ok = await remove(props.project.id)
  if (ok) open.value = false
}
</script>

<template>
  <AlertDialog v-model:open="open">
    <AlertDialogContent @escape-key-down="(e: Event) => pending && e.preventDefault()">
      <AlertDialogHeader>
        <AlertDialogTitle>Delete {{ project?.name }}?</AlertDialogTitle>
        <AlertDialogDescription>
          It will disappear from your list. This can't be undone from here.
        </AlertDialogDescription>
      </AlertDialogHeader>
      <Alert v-if="error" variant="destructive" role="alert">
        <AlertDescription>{{ error }}</AlertDescription>
      </Alert>
      <AlertDialogFooter>
        <AlertDialogCancel :disabled="pending">Cancel</AlertDialogCancel>
        <!-- A plain Button, not AlertDialogAction: the action would close the dialog at once,
             but we only want it to close after the API call succeeds. -->
        <Button variant="destructive" :disabled="pending" @click="onDelete">
          {{ pending ? 'Deleting...' : 'Delete' }}
        </Button>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>
</template>
