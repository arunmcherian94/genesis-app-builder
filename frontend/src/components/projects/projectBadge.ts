import type { ConnectedLocation } from '@/composables/useLocations'

export interface ProjectBadge {
  label: string
  variant: 'secondary' | 'destructive'
}

/**
 * What to show next to a project for its sub-account. Returns null while the sub-accounts are
 * still loading, so we never flash "Unknown sub-account" for something that is about to appear.
 */
export function projectBadge(
  locationId: string,
  locations: readonly ConnectedLocation[],
  locationsLoading: boolean,
): ProjectBadge | null {
  if (locationsLoading) return null
  const l = locations.find((x) => x.locationId === locationId)
  if (!l) return { label: 'Unknown sub-account', variant: 'secondary' }
  const name = l.locationName ?? l.locationId
  return l.status === 'connected'
    ? { label: name, variant: 'secondary' }
    : { label: `${name}: needs reconnect`, variant: 'destructive' }
}
