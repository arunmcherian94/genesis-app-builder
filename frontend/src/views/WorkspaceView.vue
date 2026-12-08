<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { RouterLink, useRoute } from 'vue-router'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '@/components/ui/resizable'
import ChatPanel from '@/components/workspace/ChatPanel.vue'
import CodePanel from '@/components/workspace/CodePanel.vue'
import PreviewPanel from '@/components/workspace/PreviewPanel.vue'
import SnapshotsSheet from '@/components/workspace/SnapshotsSheet.vue'
import WorkspaceTopBar from '@/components/workspace/WorkspaceTopBar.vue'
import { editorNotice, tabsToKeepAfterRun } from '@/components/workspace/chatRun'
import { useGeneration } from '@/composables/useGeneration'
import { useLocations } from '@/composables/useLocations'
import { useMessages } from '@/composables/useMessages'
import { usePreview } from '@/composables/usePreview'
import { useProject } from '@/composables/useProject'
import { useSnapshots } from '@/composables/useSnapshots'
import { useUnsavedGuard } from '@/composables/useUnsavedGuard'
import { useWorkspaceFiles } from '@/composables/useWorkspaceFiles'

// Read once: moving between projects goes through the dashboard, which remounts this view.
const projectId = String(useRoute().params.projectId)

const { project, loading, notFound, error, retry } = useProject(projectId)
const { locations } = useLocations()
const chat = useMessages(projectId)
const gen = useGeneration(projectId, chat.latestGeneration)
const files = useWorkspaceFiles(projectId, {
  isRunning: gen.isRunning,
  streamBuffers: gen.streamBuffers,
})
useUnsavedGuard(files.anyDirty)

// The editor follows the file being written.
watch(gen.lastStartedFile, (path) => {
  if (path !== null) files.openTab(path)
})

// A run ended: close the tabs of files it streamed but did not write. The files it wrote stay
// open until the files snapshot brings them in (it usually lands after `done`).
watch(gen.outcome, (outcome) => {
  if (outcome !== null) files.reconcileTabs(tabsToKeepAfterRun(outcome))
})

const location = computed(
  () => locations.value.find((l) => l.locationId === project.value?.locationId) ?? null,
)

// The preview runs the saved files in the iframe inside PreviewPanel.
const previewPanel = ref<InstanceType<typeof PreviewPanel> | null>(null)
const previewIframe = computed(() => previewPanel.value?.iframe ?? null)
const preview = usePreview({
  projectId,
  iframe: previewIframe,
  files: files.saved,
  passVersion: () => project.value?.passVersion ?? null,
  locationStatus: () => location.value?.status ?? null,
  filesLoading: files.loading,
})

// The Snapshots sheet and Restore. After a restore the files listener and passVersion do the rest.
const snapshotsOpen = ref(false)
const snapshots = useSnapshots(projectId, {
  open: snapshotsOpen,
  isRunning: gen.isRunning,
  anyDirty: files.anyDirty,
})

// Props want sets (cheap lookups), the composable offers predicates.
const dirtySet = computed<ReadonlySet<string>>(() => new Set(files.dirtyPaths.value))
const streamingSet = computed<ReadonlySet<string>>(
  () => new Set(files.paths.value.filter((p) => files.isStreaming(p))),
)
const readOnlySet = computed<ReadonlySet<string>>(
  () => new Set(files.paths.value.filter((p) => files.isReadOnly(p))),
)

const active = computed(() => files.activeTab.value)
const content = computed(() => (active.value === null ? '' : files.displayed(active.value)))
const saving = computed(() => active.value !== null && files.saving(active.value))
const saveError = computed(() => (active.value === null ? null : files.saveError(active.value)))

function onChange(text: string) {
  if (active.value !== null) files.setDraft(active.value, text)
}
function onSave() {
  if (active.value !== null && files.isDirty(active.value) && !files.isReadOnly(active.value))
    void files.save(active.value)
}
function onDiscard() {
  if (active.value !== null) files.discard(active.value)
}
</script>

<template>
  <div class="flex h-screen flex-col">
    <p v-if="loading" class="p-6 text-sm text-muted-foreground" role="status">
      Loading the project...
    </p>
    <div v-else-if="notFound" class="p-6">
      <p class="font-medium">Project not found</p>
      <p class="mb-3 text-sm text-muted-foreground">It may have been deleted.</p>
      <Button as-child size="sm" variant="outline">
        <RouterLink to="/dashboard">Back to the dashboard</RouterLink>
      </Button>
    </div>
    <Alert v-else-if="error" variant="destructive" class="m-6 w-auto" role="alert">
      <AlertDescription class="flex flex-wrap items-center gap-3">
        {{ error }}
        <Button size="sm" variant="outline" @click="retry">Try again</Button>
      </AlertDescription>
    </Alert>
    <template v-else-if="project">
      <WorkspaceTopBar
        :project-name="project.name"
        :location-name="location?.locationName ?? null"
        :location-status="location?.status ?? null"
        @open-snapshots="snapshotsOpen = true"
      />
      <ResizablePanelGroup direction="horizontal" class="min-h-0 flex-1">
        <ResizablePanel :default-size="30" :min-size="20">
          <ChatPanel
            :messages="chat.messages.value"
            :has-more="chat.hasMore.value"
            :loading="chat.loading.value"
            :error="chat.error.value"
            :gen="gen"
            :no-files="files.paths.value.length === 0"
            :dirty="files.anyDirty.value"
            @retry-load="chat.retry"
          />
        </ResizablePanel>
        <ResizableHandle with-handle />
        <ResizablePanel :default-size="45" :min-size="25">
          <p v-if="files.loading.value" class="p-6 text-sm text-muted-foreground" role="status">
            Loading the files...
          </p>
          <div v-else-if="files.error.value" class="p-6 text-sm">
            <p class="mb-2 text-destructive" role="alert">{{ files.error.value }}</p>
            <Button size="sm" variant="outline" @click="files.retry">Try again</Button>
          </div>
          <CodePanel
            v-else
            :paths="files.paths.value"
            :open-tabs="files.openTabs.value"
            :active-tab="active"
            :content="content"
            :dirty="dirtySet"
            :streaming="streamingSet"
            :read-only="readOnlySet"
            :saving="saving"
            :save-error="saveError"
            :notice="editorNotice(gen.mode.value)"
            @open="files.openTab"
            @close="files.closeTab"
            @change="onChange"
            @save="onSave"
            @discard="onDiscard"
          />
        </ResizablePanel>
        <ResizableHandle with-handle />
        <ResizablePanel :default-size="25" :min-size="15">
          <PreviewPanel
            ref="previewPanel"
            :state="preview.state.value"
            :error-detail="preview.errorDetail.value"
            :location-name="location?.locationName ?? null"
            @refresh="preview.refresh"
          />
        </ResizablePanel>
      </ResizablePanelGroup>
      <SnapshotsSheet
        v-model:open="snapshotsOpen"
        :rows="snapshots.rows.value"
        :loading="snapshots.loading.value"
        :error="snapshots.error.value"
        :latest-snapshot-id="project.latestSnapshotId"
        :has-unsnapshotted-edits="project.hasUnsnapshottedEdits"
        :generations-by-id="chat.generationsById.value"
        :can-restore="snapshots.canRestore.value"
        :blocked-reason="snapshots.blockedReason.value"
        :restoring="snapshots.restoring.value"
        :restore-error="snapshots.restoreError.value"
        @restore="snapshots.restore"
      />
    </template>
  </div>
</template>
