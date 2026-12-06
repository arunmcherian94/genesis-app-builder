// Spikes (S1 only, removed before merge): run a small Vue 3 + TypeScript
// project in Sandpack's hosted bundler and let it call our health endpoint.
import { onScopeDispose, ref, type Ref } from 'vue'
import {
  loadSandpackClient,
  type SandboxSetup,
  type SandpackClient,
} from '@codesandbox/sandpack-client'
import { apiBaseUrl } from '@/config'

const APP_VUE = `<script setup lang="ts">
import HealthBadge from './HealthBadge.vue'
const title: string = 'Hello from Sandpack'
</script>

<template>
  <h1>{{ title }}</h1>
  <HealthBadge />
</template>
`

const HEALTH_BADGE_VUE = `<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { API_BASE_URL } from '../config'

const text = ref<string>('health: loading')

onMounted(async () => {
  try {
    const res = await fetch(API_BASE_URL + '/v1/health')
    const body: { status: string } = await res.json()
    text.value = 'health: ' + body.status
  } catch (e) {
    text.value = 'health error: ' + String(e)
  }
})
</script>

<template>
  <p id="health">{{ text }}</p>
</template>
`

function buildSetup(): SandboxSetup {
  return {
    files: {
      '/package.json': {
        code: JSON.stringify({
          main: '/src/main.ts',
          dependencies: { vue: '^3.2.8' },
          devDependencies: { '@vue/cli-plugin-babel': '4.5.0', typescript: '^4.9.5' },
        }),
      },
      '/config.ts': { code: `export const API_BASE_URL: string = ${JSON.stringify(apiBaseUrl)}\n` },
      '/src/main.ts': {
        code: `import { createApp } from 'vue'\nimport App from './App.vue'\n\ncreateApp(App).mount('#app')\n`,
      },
      '/src/shims-vue.d.ts': {
        code: `declare module '*.vue' {\n  const c: unknown\n  export default c\n}\n`,
      },
      '/src/App.vue': { code: APP_VUE },
      '/src/HealthBadge.vue': { code: HEALTH_BADGE_VUE },
      '/public/index.html': {
        code: '<!DOCTYPE html><html><body><div id="app"></div></body></html>',
      },
    },
    entry: '/src/main.ts',
    // Sandpack's own Vue (2 and 3) template id; Vue 3 is picked by the vue ^3 dependency.
    template: 'vue-cli',
  }
}

export function useSandpackSpike(iframe: Ref<HTMLIFrameElement | null>) {
  const status = ref('idle')
  const bundlerUrl = ref<string | null>(null)
  const messages = ref<string[]>([])
  let client: SandpackClient | null = null
  let unsubscribe: (() => void) | null = null

  function log(line: string): void {
    messages.value = [...messages.value, line].slice(-15)
  }

  function stop(): void {
    unsubscribe?.()
    client?.destroy()
    client = null
    unsubscribe = null
  }
  onScopeDispose(stop)

  async function run(): Promise<void> {
    if (!iframe.value) return
    stop()
    status.value = 'loading client'
    messages.value = []
    try {
      client = await loadSandpackClient(iframe.value, buildSetup(), {
        showOpenInCodeSandbox: false,
      })
      bundlerUrl.value = client.iframe.getAttribute('src') ?? iframe.value.src
      unsubscribe = client.listen((msg) => {
        // Message types are a wide union; for a spike just record each one.
        const m = msg as { type: string; status?: string }
        if (m.type === 'status' && m.status) status.value = m.status
        else if (m.type === 'done' || m.type === 'success') status.value = m.type
        log(JSON.stringify(m).slice(0, 300))
      })
    } catch (e) {
      status.value = 'error'
      log(e instanceof Error ? `${e.name}: ${e.message}` : 'failed')
    }
  }

  return { status, bundlerUrl, messages, run }
}
