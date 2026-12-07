<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import type { ProjectItem } from '@/composables/useProjects'
import { useProjectActions } from '@/composables/useProjectActions'
import { PROJECT_DESCRIPTION_MAX, PROJECT_NAME_MAX } from './limits'

const props = defineProps<{ project: ProjectItem | null }>()
const open = defineModel<boolean>('open', { required: true })

const { rename, pending, error, clearError } = useProjectActions()

const name = ref('')
const description = ref('')
const canSubmit = computed(() => name.value.trim() !== '' && !pending.value)

// Prefill from the project each time the dialog opens.
watch(open, (isOpen) => {
  if (isOpen && props.project) {
    name.value = props.project.name
    description.value = props.project.description
    clearError()
  }
})

// Esc and outside clicks must not close the dialog while the request is in flight.
function keepOpenWhilePending(e: Event) {
  if (pending.value) e.preventDefault()
}

async function onSubmit() {
  if (!props.project || !canSubmit.value) return
  const ok = await rename(props.project.id, {
    name: name.value.trim(),
    description: description.value.trim(),
  })
  if (ok) open.value = false
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent
      @escape-key-down="keepOpenWhilePending"
      @interaction-outside="keepOpenWhilePending"
    >
      <form class="flex flex-col gap-4" @submit.prevent="onSubmit">
        <DialogHeader>
          <DialogTitle>Rename project</DialogTitle>
          <DialogDescription>Change the name or description.</DialogDescription>
        </DialogHeader>

        <div class="flex flex-col gap-2">
          <Label for="rename-name">Name</Label>
          <Input id="rename-name" v-model="name" :maxlength="PROJECT_NAME_MAX" required />
        </div>

        <div class="flex flex-col gap-2">
          <Label for="rename-description">Description (optional)</Label>
          <Textarea
            id="rename-description"
            v-model="description"
            :maxlength="PROJECT_DESCRIPTION_MAX"
            rows="3"
          />
        </div>

        <Alert v-if="error" variant="destructive" role="alert">
          <AlertDescription>{{ error }}</AlertDescription>
        </Alert>

        <DialogFooter>
          <Button type="button" variant="outline" :disabled="pending" @click="open = false">
            Cancel
          </Button>
          <Button type="submit" :disabled="!canSubmit">
            {{ pending ? 'Saving...' : 'Save' }}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
</template>
