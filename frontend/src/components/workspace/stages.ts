import type { StageName } from '@/composables/useGeneration'

const BASE: readonly StageName[] = ['checking', 'planning', 'generating', 'validating', 'saving']

/** The stepper's stages in order. `repairing` sits after `validating`, and only once reached. */
export function stageList(current: StageName | null): StageName[] {
  if (current !== 'repairing') return [...BASE]
  const i = BASE.indexOf('validating')
  return [...BASE.slice(0, i + 1), 'repairing', ...BASE.slice(i + 1)]
}
