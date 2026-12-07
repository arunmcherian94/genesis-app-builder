import { describe, expect, it } from 'vitest'
import { stageList } from './stages'

describe('stageList', () => {
  it('omits repairing until it is reached', () => {
    expect(stageList(null)).toEqual(['checking', 'planning', 'generating', 'validating', 'saving'])
    expect(stageList('validating')).not.toContain('repairing')
  })
  it('puts repairing after validating', () => {
    expect(stageList('repairing')).toEqual([
      'checking',
      'planning',
      'generating',
      'validating',
      'repairing',
      'saving',
    ])
  })
})
