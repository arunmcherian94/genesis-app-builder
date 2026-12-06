// Spikes (S1 only, removed before merge).
export interface SseEvent {
  event: string
  data: unknown
}

/**
 * Incremental Server-Sent Events parser. Feed it decoded text chunks as they
 * arrive; it returns the events completed by that chunk and keeps the partial
 * remainder for the next call. A frame ends at a blank line.
 */
export function createSseParser(): (chunk: string) => SseEvent[] {
  let buffer = ''
  return (chunk) => {
    buffer += chunk
    const frames = buffer.split('\n\n')
    buffer = frames.pop() ?? ''
    const events: SseEvent[] = []
    for (const frame of frames) {
      let event = 'message'
      const dataLines: string[] = []
      for (const line of frame.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim()
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
      }
      if (dataLines.length === 0) continue
      try {
        events.push({ event, data: JSON.parse(dataLines.join('\n')) })
      } catch {
        // ignore a malformed frame
      }
    }
    return events
  }
}
