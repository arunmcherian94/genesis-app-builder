<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import type { ConnectedLocation } from '@/composables/useLocations'
import { useProjectActions } from '@/composables/useProjectActions'
import { PROJECT_DESCRIPTION_MAX, PROJECT_NAME_MAX } from './limits'

const props = defineProps<{
  locations: readonly ConnectedLocation[]
  loading: boolean
  error: string | null
}>()

// `v-model:open` on the parent is two-way: it passes `open` in and receives
// `update:open` when the dialog wants to close (Esc, overlay click, Cancel).
const open = defineModel<boolean>('open', { required: true })

const { create, pending, error: createError, clearError } = useProjectActions()
const router = useRouter()

const name = ref('')
const description = ref('')
const locationId = ref('')

// Only sub-accounts that are working can host a new project.
const connected = computed(() => props.locations.filter((l) => l.status === 'connected'))
// The chosen sub-account must still be connected (it can go stale while the dialog is open).
const canSubmit = computed(
  () =>
    name.value.trim() !== '' &&
    connected.value.some((l) => l.locationId === locationId.value) &&
    !pending.value,
)

// Start every time from an empty form with no error.
watch(open, (isOpen) => {
  if (isOpen) {
    name.value = ''
    description.value = ''
    locationId.value = ''
    clearError()
  }
})

// Esc and outside clicks must not close the dialog while the request is in flight.
function keepOpenWhilePending(e: Event) {
  if (pending.value) e.preventDefault()
}

async function onSubmit() {
  if (!canSubmit.value) return
  const id = await create({
    name: name.value.trim(),
    ...(description.value.trim() ? { description: description.value.trim() } : {}),
    locationId: locationId.value,
  })
  if (id === null) return // stays open with the error
  open.value = false
  // Straight into the new project: describing the app is the next step.
  await router.push({ name: 'workspace', params: { projectId: id } })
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
          <DialogTitle>New project</DialogTitle>
          <DialogDescription>
            A project is one app, tied to one connected sub-account.
          </DialogDescription>
        </DialogHeader>

        <div class="flex flex-col gap-2">
          <Label for="project-name">Name</Label>
          <Input id="project-name" v-model="name" :maxlength="PROJECT_NAME_MAX" required />
        </div>

        <div class="flex flex-col gap-2">
          <Label for="project-description">Description (optional)</Label>
          <Textarea
            id="project-description"
            v-model="description"
            :maxlength="PROJECT_DESCRIPTION_MAX"
            rows="3"
          />
        </div>

        <div class="flex flex-col gap-2">
          <Label for="project-location">Sub-account</Label>
          <p v-if="props.loading" class="text-muted-foreground text-sm" role="status">
            Loading sub-accounts...
          </p>
          <p v-else-if="props.error" class="text-destructive text-sm" role="alert">
            Sub-accounts couldn't be loaded. Close this and try again.
          </p>
          <p v-else-if="connected.length === 0" class="text-muted-foreground text-sm">
            Connect a sub-account first
          </p>
          <Select v-else v-model="locationId">
            <SelectTrigger id="project-location" class="w-full">
              <SelectValue placeholder="Choose a sub-account" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem v-for="l in connected" :key="l.locationId" :value="l.locationId">
                {{ l.locationName ?? l.locationId }}
              </SelectItem>
            </SelectContent>
          </Select>
        </div>

        <Alert v-if="createError" variant="destructive" role="alert">
          <AlertDescription>{{ createError }}</AlertDescription>
        </Alert>

        <DialogFooter>
          <Button type="button" variant="outline" :disabled="pending" @click="open = false">
            Cancel
          </Button>
          <Button type="submit" :disabled="!canSubmit">
            {{ pending ? 'Creating...' : 'Create' }}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
</template>
