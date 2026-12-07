import { describe, expect, it } from 'vitest'
import type { ConnectedLocation } from '@/composables/useLocations'
import { projectBadge } from './projectBadge'

const loc = (over: Partial<ConnectedLocation>): ConnectedLocation => ({
  locationId: 'L1',
  locationName: 'Main',
  status: 'connected',
  connectedAt: null,
  ...over,
})

describe('projectBadge', () => {
  it('shows the name for a connected sub-account', () => {
    expect(projectBadge('L1', [loc({})], false)).toEqual({ label: 'Main', variant: 'secondary' })
  })

  it('flags a sub-account that needs reconnecting', () => {
    expect(projectBadge('L1', [loc({ status: 'needs_reconnect' })], false)).toEqual({
      label: 'Main: needs reconnect',
      variant: 'destructive',
    })
  })

  it('falls back to the id when the name is unknown', () => {
    expect(projectBadge('L1', [loc({ locationName: null })], false)?.label).toBe('L1')
  })

  it('says unknown when no sub-account matches', () => {
    expect(projectBadge('L2', [loc({})], false)).toEqual({
      label: 'Unknown sub-account',
      variant: 'secondary',
    })
  })

  it('shows nothing while sub-accounts are loading', () => {
    expect(projectBadge('L2', [], true)).toBeNull()
  })
})
