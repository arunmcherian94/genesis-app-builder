import { describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { ConnectedLocation } from '@/composables/useLocations'
import NewProjectDialog from './NewProjectDialog.vue'

vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn<() => Promise<void>>() }) }))
vi.mock('@/composables/useProjectActions', async () => {
  const { ref } = await import('vue')
  return {
    useProjectActions: () => ({
      create: vi.fn<() => Promise<string | null>>(),
      pending: ref(false),
      error: ref(null),
      clearError: vi.fn<() => void>(),
    }),
  }
})

const loc = (over: Partial<ConnectedLocation>): ConnectedLocation => ({
  locationId: 'L1',
  locationName: 'Main',
  status: 'connected',
  connectedAt: null,
  ...over,
})

// Dialog content renders in a portal, so look it up on document.body.
async function mountDialog(props: {
  locations: ConnectedLocation[]
  loading?: boolean
  error?: string | null
}) {
  const w = mount(NewProjectDialog, {
    attachTo: document.body,
    props: { open: true, loading: false, error: null, ...props },
  })
  await flushPromises()
  return w
}

const dialogText = () => document.body.querySelector('[role="dialog"]')?.textContent ?? ''
const createButton = () =>
  [...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
    (b) => b.textContent?.trim() === 'Create',
  )

describe('NewProjectDialog', () => {
  it('asks to connect first when only a needs_reconnect sub-account exists', async () => {
    const w = await mountDialog({ locations: [loc({ status: 'needs_reconnect' })] })
    expect(dialogText()).toContain('Connect a sub-account first')
    expect(createButton()?.disabled).toBe(true)
    w.unmount()
  })

  it('keeps Create disabled with a connected sub-account but a blank name', async () => {
    const w = await mountDialog({ locations: [loc({})] })
    expect(dialogText()).not.toContain('Connect a sub-account first')
    expect(createButton()?.disabled).toBe(true)
    w.unmount()
  })

  it('shows loading, not the connect hint, while sub-accounts load', async () => {
    const w = await mountDialog({ locations: [], loading: true })
    expect(dialogText()).toContain('Loading sub-accounts...')
    expect(dialogText()).not.toContain('Connect a sub-account first')
    w.unmount()
  })

  it('says sub-accounts could not be loaded after a listener error', async () => {
    const w = await mountDialog({ locations: [], error: 'Could not load your sub-accounts.' })
    expect(dialogText()).toContain("Sub-accounts couldn't be loaded")
    expect(dialogText()).not.toContain('Connect a sub-account first')
    w.unmount()
  })
})
