import { describe, expect, it } from 'vitest'
import { createSseParser, type SseEvent } from './sse'

function parse(chunks: string[], withEnd = true): SseEvent[] {
  const out: SseEvent[] = []
  const parser = createSseParser((e) => out.push(e))
  for (const c of chunks) parser.feed(c)
  if (withEnd) parser.end()
  return out
}

describe('createSseParser', () => {
  it('parses one event with id, event and data', () => {
    expect(parse(['id: 1\nevent: stage\ndata: {"name":"checking"}\n\n'])).toEqual([
      { id: '1', event: 'stage', data: '{"name":"checking"}' },
    ])
  })

  it('parses several events in one chunk', () => {
    const out = parse(['event: a\ndata: 1\n\nevent: b\ndata: 2\n\n'])
    expect(out.map((e) => [e.event, e.data])).toEqual([
      ['a', '1'],
      ['b', '2'],
    ])
  })

  it('joins an event split across chunks anywhere, even mid-field', () => {
    const text = 'event: token\ndata: {"path":"src/App.vue","text":"<template>"}\n\n'
    const chunks = text.split('') // one character per chunk
    expect(parse(chunks)).toEqual([
      { event: 'token', data: '{"path":"src/App.vue","text":"<template>"}' },
    ])
  })

  it('handles \\r\\n line endings, including a \\r\\n split between chunks', () => {
    expect(parse(['event: a\r\ndata: 1\r', '\n\r', '\n'])).toEqual([{ event: 'a', data: '1' }])
  })

  it('treats a lone \\r as a line ending', () => {
    expect(parse(['event: a\rdata: 1\r\r'])).toEqual([{ event: 'a', data: '1' }])
  })

  it('joins multi-line data with \\n', () => {
    expect(parse(['data: line one\ndata: line two\ndata:\n\n'])).toEqual([
      { event: 'message', data: 'line one\nline two\n' },
    ])
  })

  it('ignores comment lines and blocks with no data', () => {
    expect(parse([': keep-alive\n\nevent: only-a-name\n\ndata: x\n\n'])).toEqual([
      { event: 'message', data: 'x' },
    ])
  })

  it('defaults a missing event name to "message" and strips only one leading space', () => {
    expect(parse(['data:  two spaces\n\ndata:none\n\n'])).toEqual([
      { event: 'message', data: ' two spaces' },
      { event: 'message', data: 'none' },
    ])
  })

  it('keeps the last id for later events and ignores unknown fields', () => {
    expect(parse(['id: 7\nretry: 100\nfoo: bar\ndata: a\n\ndata: b\n\n'])).toEqual([
      { id: '7', event: 'message', data: 'a' },
      { id: '7', event: 'message', data: 'b' },
    ])
  })

  it('drops an event that never got its closing blank line', () => {
    expect(parse(['event: done\ndata: {}\n'])).toEqual([])
    expect(parse(['event: done\ndata: {}'])).toEqual([])
  })

  it('strips a leading byte-order mark', () => {
    expect(parse(['﻿data: x\n\n'])).toEqual([{ event: 'message', data: 'x' }])
  })
})
