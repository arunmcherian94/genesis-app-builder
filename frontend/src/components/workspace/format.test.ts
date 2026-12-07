import { describe, expect, it } from 'vitest'
import { formatElapsed } from './format'

describe('formatElapsed', () => {
  it('formats m:ss', () => {
    expect(formatElapsed(0)).toBe('0:00')
    expect(formatElapsed(9_999)).toBe('0:09')
    expect(formatElapsed(65_000)).toBe('1:05')
    expect(formatElapsed(75 * 60_000)).toBe('75:00')
  })
  it('clamps negatives to zero', () => {
    expect(formatElapsed(-500)).toBe('0:00')
  })
})
