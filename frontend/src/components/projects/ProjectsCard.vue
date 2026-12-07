<script setup lang="ts">
import { computed, ref } from 'vue'
import { RouterLink } from 'vue-router'
import { EllipsisIcon } from '@lucide/vue'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import type { ConnectedLocation } from '@/composables/useLocations'
import { useProjects, type ProjectItem } from '@/composables/useProjects'
import { projectBadge } from './projectBadge'
import DeleteProjectDialog from './DeleteProjectDialog.vue'
import NewProjectDialog from './NewProjectDialog.vue'
import RenameProjectDialog from './RenameProjectDialog.vue'

const { projects, loading, error, retry } = useProjects()
const props = defineProps<{
  locations: readonly ConnectedLocation[]
  locationsLoading: boolean
  locationsError: string | null
}>()

// Each dialog has its own open flag; rename/delete also remember which project they act on.
const newOpen = ref(false)
const renameOpen = ref(false)
const deleteOpen = ref(false)
const target = ref<ProjectItem | null>(null)

const badges = computed(
  () =>
    new Map(
      projects.value.map((p) => [
        p.id,
        projectBadge(p.locationId, props.locations, props.locationsLoading),
      ]),
    ),
)

function startRename(p: ProjectItem) {
  target.value = p
  renameOpen.value = true
}
function startDelete(p: ProjectItem) {
  target.value = p
  deleteOpen.value = true
}
</script>

<template>
  <Card>
    <CardHeader class="flex flex-row items-start justify-between gap-3">
      <div class="flex flex-col gap-1.5">
        <CardTitle>Projects</CardTitle>
        <CardDescription>Each project is an app built on one sub-account.</CardDescription>
      </div>
      <Button size="sm" @click="newOpen = true">New project</Button>
    </CardHeader>
    <CardContent class="flex flex-col gap-4">
      <p v-if="loading" class="text-muted-foreground text-sm" role="status">Loading projects...</p>
      <Alert v-else-if="error" variant="destructive" role="alert">
        <AlertDescription class="flex flex-wrap items-center gap-3">
          {{ error }}
          <Button size="sm" variant="outline" @click="retry">Try again</Button>
        </AlertDescription>
      </Alert>
      <div v-else-if="projects.length === 0">
        <p class="font-medium">No projects yet</p>
        <p class="text-muted-foreground text-sm">Create a project to start building.</p>
      </div>
      <ul v-else class="flex flex-col gap-3" aria-label="Projects">
        <li v-for="p in projects" :key="p.id" class="flex items-center justify-between gap-3">
          <div class="min-w-0">
            <RouterLink
              :to="{ name: 'workspace', params: { projectId: p.id } }"
              class="block truncate font-medium hover:underline"
              :title="p.name"
            >
              {{ p.name }}
            </RouterLink>
            <p
              v-if="p.description"
              class="text-muted-foreground truncate text-sm"
              :title="p.description"
            >
              {{ p.description }}
            </p>
          </div>
          <div class="flex shrink-0 items-center gap-2">
            <Badge v-if="badges.get(p.id)" :variant="badges.get(p.id)?.variant">
              {{ badges.get(p.id)?.label }}
            </Badge>
            <DropdownMenu>
              <DropdownMenuTrigger as-child>
                <Button variant="ghost" size="icon-sm" :aria-label="`Actions for ${p.name}`">
                  <EllipsisIcon aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem @select="startRename(p)">Rename</DropdownMenuItem>
                <DropdownMenuItem variant="destructive" @select="startDelete(p)">
                  Delete
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </li>
      </ul>
    </CardContent>
  </Card>

  <NewProjectDialog
    v-model:open="newOpen"
    :locations="props.locations"
    :loading="props.locationsLoading"
    :error="props.locationsError"
  />
  <RenameProjectDialog v-model:open="renameOpen" :project="target" />
  <DeleteProjectDialog v-model:open="deleteOpen" :project="target" />
</template>
