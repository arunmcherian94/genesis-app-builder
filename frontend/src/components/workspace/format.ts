/** Elapsed milliseconds as `m:ss` (minutes are not capped: 75 minutes is `75:00`). */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

/**
 * A wait in seconds, for a countdown: `m:ss` under an hour, `h h m min` from an hour (a daily
 * limit can be most of a day away, and `600:00` reads badly).
 */
export function formatWait(seconds: number): string {
  const total = Math.max(0, Math.ceil(seconds))
  if (total < 3600) return formatElapsed(total * 1000)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  return m === 0 ? `${h} h` : `${h} h ${m} min`
}
