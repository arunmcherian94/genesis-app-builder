<script setup lang="ts">
// Spikes (S1 only, removed before merge): a dev page for the four S1 experiments.
import { ref } from 'vue'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { useHighLevelCorsSpike } from '@/composables/spikes/useHighLevelCorsSpike'
import { useSandpackSpike } from '@/composables/spikes/useSandpackSpike'
import { useSpikeStream } from '@/composables/spikes/useSpikeStream'

const stream = useSpikeStream()
const iframe = ref<HTMLIFrameElement | null>(null)
const sandpack = useSandpackSpike(iframe)
const cors = useHighLevelCorsSpike()
</script>

<template>
  <main class="mx-auto max-w-3xl space-y-6 p-6">
    <h1 class="text-2xl font-semibold">S1 spikes</h1>

    <Card>
      <CardHeader>
        <CardTitle>Stream and disconnect (spikes a and b)</CardTitle>
        <CardDescription>
          Tokens should arrive spread over the run, not all at the end. Close this tab mid-run,
          reopen it and press "Check run": the server should still finish the run.
        </CardDescription>
      </CardHeader>
      <CardContent class="space-y-3 text-sm">
        <div class="flex gap-2">
          <Button :disabled="stream.running.value" @click="stream.start()">Start stream</Button>
          <Button variant="outline" :disabled="!stream.runId.value" @click="stream.checkRun()">
            Check run
          </Button>
        </div>
        <p>
          runId: <code data-testid="run-id">{{ stream.runId.value ?? '-' }}</code>
        </p>
        <p>
          tokens received:
          <strong data-testid="token-count">{{ stream.tokenCount.value }}</strong> · first token
          after: {{ stream.firstTokenMs.value ?? '-' }} ms
          <span v-if="stream.doneTicks.value !== null"
            >· done, server ticks: {{ stream.doneTicks.value }}</span
          >
        </p>
        <p v-if="stream.error.value" role="alert" class="text-destructive">
          {{ stream.error.value }}
        </p>
        <table v-if="stream.head.value.length" class="text-muted-foreground w-full text-left">
          <thead>
            <tr>
              <th>#</th>
              <th>server t (ms)</th>
              <th>client arrival (ms)</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in stream.head.value" :key="row.i">
              <td>{{ row.i }}</td>
              <td>{{ row.serverMs }}</td>
              <td>{{ row.clientMs }}</td>
            </tr>
            <tr v-if="stream.tail.value.length">
              <td colspan="3">...</td>
            </tr>
            <tr v-for="row in stream.tail.value" :key="row.i">
              <td>{{ row.i }}</td>
              <td>{{ row.serverMs }}</td>
              <td>{{ row.clientMs }}</td>
            </tr>
          </tbody>
        </table>
        <pre
          v-if="stream.runDoc.value"
          class="bg-muted overflow-auto rounded p-2"
          data-testid="run-doc"
          >{{ stream.runDoc.value }}</pre>
      </CardContent>
    </Card>

    <Card>
      <CardHeader>
        <CardTitle>Sandpack (spike c)</CardTitle>
        <CardDescription>
          A two-file Vue 3 + TypeScript project; the child component fetches /v1/health.
        </CardDescription>
      </CardHeader>
      <CardContent class="space-y-3 text-sm">
        <Button @click="sandpack.run()">Run in Sandpack</Button>
        <p>
          status: <strong data-testid="sandpack-status">{{ sandpack.status.value }}</strong>
        </p>
        <p>
          bundler URL: <code>{{ sandpack.bundlerUrl.value ?? '-' }}</code>
        </p>
        <ul class="text-muted-foreground list-disc pl-5">
          <li v-for="(m, i) in sandpack.messages.value" :key="i" class="break-all">{{ m }}</li>
        </ul>
        <iframe
          ref="iframe"
          title="Sandpack preview"
          class="border-border h-48 w-full rounded border"
        />
      </CardContent>
    </Card>

    <Card>
      <CardHeader>
        <CardTitle>HighLevel CORS (spike d)</CardTitle>
        <CardDescription>
          "TypeError: Failed to fetch" means the browser blocked the call (CORS); an HTTP status
          such as 401 means HighLevel allows browser calls.
        </CardDescription>
      </CardHeader>
      <CardContent class="space-y-3 text-sm">
        <div class="flex items-center gap-3">
          <Button variant="outline" @click="cors.runSimple()">Simple GET</Button>
          <span data-testid="cors-simple">{{ cors.simple.value ?? '-' }}</span>
        </div>
        <div class="flex items-center gap-3">
          <Button variant="outline" @click="cors.runRealistic()">Realistic call</Button>
          <span data-testid="cors-realistic">{{ cors.realistic.value ?? '-' }}</span>
        </div>
      </CardContent>
    </Card>
  </main>
</template>
