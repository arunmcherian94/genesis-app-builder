<script setup lang="ts">
import { ref } from 'vue'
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
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import type { GenerationRecord } from '@/composables/useGeneration'
import {
  formatSnapshotTime,
  isCurrent,
  sourceLabel,
  sourceNote,
  summaryFirstLine,
  type SnapshotRow,
} from '@/composables/useSnapshots'

const props = defineProps<{
  rows: readonly SnapshotRow[]
  loading: boolean
  error: string | null
  latestSnapshotId: string | null
  /** Run records already loaded for the chat, by generation id (for the summary line). */
  generationsById: ReadonlyMap<string, GenerationRecord>
  canRestore: boolean
  blockedReason: string | null
  /** The snapshot being restored right now, or null. */
  restoring: string | null
  restoreError: string | null
}>()

const emit = defineEmits<{ restore: [snapshotId: string] }>()
const open = defineModel<boolean>('open', { required: true })

// The row the user asked to restore; the confirm dialog is open while this is set.
const pendingId = ref<string | null>(null)
const confirmOpen = ref(false)

function ask(id: string) {
  pendingId.value = id
  confirmOpen.value = true
}
function confirm() {
  if (pendingId.value !== null) emit('restore', pendingId.value)
  confirmOpen.value = false
  pendingId.value = null
}
function summaryOf(row: SnapshotRow): string | null {
  if (row.source !== 'generation') return sourceNote(row.source)
  if (row.generationId === null) return null
  return summaryFirstLine(props.generationsById.get(row.generationId)?.summary)
}
</script>

<template>
  <Sheet v-model:open="open">
    <SheetContent side="right" class="flex w-96 flex-col gap-0 sm:max-w-md">
      <SheetHeader>
        <SheetTitle>Snapshots</SheetTitle>
        <SheetDescription>Earlier versions of your app, newest first.</SheetDescription>
      </SheetHeader>
      <div class="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 pb-4">
        <Alert v-if="restoreError" variant="destructive" role="alert">
          <AlertDescription>{{ restoreError }}</AlertDescription>
        </Alert>
        <p v-if="blockedReason" class="text-xs text-muted-foreground">{{ blockedReason }}</p>
        <p v-if="loading" class="text-sm text-muted-foreground" role="status">
          Loading the snapshots...
        </p>
        <p v-else-if="error" class="text-sm text-destructive" role="alert">{{ error }}</p>
        <p v-else-if="rows.length === 0" class="text-sm text-muted-foreground">
          No snapshots yet. One is saved after every run.
        </p>
        <ul v-else class="space-y-2">
          <li v-for="row in rows" :key="row.id" class="rounded-md border p-3">
            <div class="flex items-center gap-2">
              <span class="text-sm font-medium">{{ sourceLabel(row.source) }}</span>
              <Badge v-if="isCurrent(row, latestSnapshotId)" variant="secondary">Current</Badge>
              <Button
                size="sm"
                variant="outline"
                class="ml-auto"
                :disabled="!canRestore || restoring !== null"
                @click="ask(row.id)"
              >
                {{ restoring === row.id ? 'Restoring...' : 'Restore' }}
              </Button>
            </div>
            <p class="mt-1 text-xs text-muted-foreground">
              {{ formatSnapshotTime(row.createdAt) }} · {{ row.fileCount }}
              {{ row.fileCount === 1 ? 'file' : 'files' }}
            </p>
            <p v-if="summaryOf(row)" class="mt-1 truncate text-xs">{{ summaryOf(row) }}</p>
          </li>
        </ul>
      </div>
    </SheetContent>
  </Sheet>

  <AlertDialog v-model:open="confirmOpen">
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>Restore this version?</AlertDialogTitle>
        <AlertDialogDescription>
          Your current files are kept as a snapshot first.
        </AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel>Cancel</AlertDialogCancel>
        <Button @click="confirm">Restore</Button>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>
</template>
