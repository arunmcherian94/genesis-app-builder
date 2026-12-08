import { describe, expect, it } from 'vitest'
import { formatElapsed, formatWait } from './format'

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

describe('formatWait', () => {
  it('uses m:ss under an hour, rounding up a part second', () => {
    expect(formatWait(0)).toBe('0:00')
    expect(formatWait(9.2)).toBe('0:10')
    expect(formatWait(505)).toBe('8:25')
    expect(formatWait(3599)).toBe('59:59')
  })
  it('uses hours and minutes from an hour', () => {
    expect(formatWait(3600)).toBe('1 h')
    expect(formatWait(8 * 3600 + 5 * 60 + 30)).toBe('8 h 5 min')
  })
  it('clamps negatives to zero', () => {
    expect(formatWait(-3)).toBe('0:00')
  })
})
