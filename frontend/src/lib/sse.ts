// A small server-sent events parser (the text/event-stream format), with no I/O of its own.
// The generation stream is a POST with a login header, which the browser's EventSource can't
// send, so the stream is read with fetch and its text is fed here chunk by chunk.

export interface SseEvent {
  /** The `event:` field; `message` when the event has none. */
  event: string
  /** The `data:` lines joined with `\n`. */
  data: string
  /** The last `id:` seen, if any. */
  id?: string
}

export interface SseParser {
  /** Feeds the next piece of text. Pieces may split lines and events anywhere. */
  feed(chunk: string): void
  /** The stream ended. An event without its closing blank line is dropped, as the format says. */
  end(): void
}

export function createSseParser(onEvent: (event: SseEvent) => void): SseParser {
  let buffer = ''
  let first = true
  let eventName = ''
  let dataLines: string[] = []
  let lastId: string | undefined

  function dispatch() {
    // A block with no data lines (only comments, `event:` or `id:`) is not an event.
    if (dataLines.length > 0) {
      onEvent({
        event: eventName || 'message',
        data: dataLines.join('\n'),
        ...(lastId !== undefined ? { id: lastId } : {}),
      })
    }
    eventName = ''
    dataLines = []
  }

  function processLine(line: string) {
    if (line === '') return dispatch()
    if (line.startsWith(':')) return // a comment
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') eventName = value
    else if (field === 'data') dataLines.push(value)
    else if (field === 'id' && !value.includes('\0')) lastId = value
    // `retry` and unknown fields are ignored.
  }

  function feed(chunk: string) {
    if (first && chunk !== '') {
      first = false
      if (chunk.startsWith('﻿')) chunk = chunk.slice(1)
    }
    buffer += chunk
    let start = 0
    for (let i = 0; i < buffer.length; i++) {
      const ch = buffer[i]
      if (ch !== '\n' && ch !== '\r') continue
      // A `\r` at the very end may be the first half of a `\r\n` split across chunks: wait.
      if (ch === '\r' && i === buffer.length - 1) break
      processLine(buffer.slice(start, i))
      if (ch === '\r' && buffer[i + 1] === '\n') i++
      start = i + 1
    }
    buffer = buffer.slice(start)
  }

  function end() {
    // A lone trailing `\r` still ends a line.
    if (buffer.endsWith('\r')) processLine(buffer.slice(0, -1))
    buffer = ''
    eventName = ''
    dataLines = []
  }

  return { feed, end }
}
