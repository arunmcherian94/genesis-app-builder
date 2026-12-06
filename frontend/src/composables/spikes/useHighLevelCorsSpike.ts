// Spikes (S1 only, removed before merge): can a browser call HighLevel directly?
import { ref } from 'vue'

const HIGHLEVEL_BASE = 'https://services.leadconnectorhq.com'

export function useHighLevelCorsSpike() {
  const simple = ref<string | null>(null)
  const realistic = ref<string | null>(null)

  async function probe(url: string, init?: RequestInit): Promise<string> {
    try {
      const res = await fetch(url, init)
      return `HTTP ${res.status} (the browser allowed reading the response)`
    } catch (e) {
      return e instanceof Error ? `${e.name}: ${e.message} (blocked by the browser?)` : 'blocked'
    }
  }

  async function runSimple(): Promise<void> {
    simple.value = 'running...'
    simple.value = await probe(`${HIGHLEVEL_BASE}/`)
  }

  // Authorization + Version headers force a CORS preflight, like a real API call.
  // The token is invalid on purpose: no real credentials.
  async function runRealistic(): Promise<void> {
    realistic.value = 'running...'
    realistic.value = await probe(`${HIGHLEVEL_BASE}/contacts/?locationId=test`, {
      headers: { Authorization: 'Bearer invalid', Version: '2021-07-28' },
    })
  }

  return { simple, realistic, runSimple, runRealistic }
}
