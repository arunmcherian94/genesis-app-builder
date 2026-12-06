import { describe, expect, it } from 'vitest'
import { createSseParser } from './parseSse'

describe('createSseParser', () => {
  it('parses complete frames', () => {
    const parse = createSseParser()
    expect(parse('event: token\ndata: {"i":1}\n\nevent: done\ndata: {"ticks":1}\n\n')).toEqual([
      { event: 'token', data: { i: 1 } },
      { event: 'done', data: { ticks: 1 } },
    ])
  })

  it('keeps a frame split across chunks until it is complete', () => {
    const parse = createSseParser()
    expect(parse('event: token\ndata: {"i"')).toEqual([])
    expect(parse(':2}\n\n')).toEqual([{ event: 'token', data: { i: 2 } }])
  })

  it('skips malformed data', () => {
    const parse = createSseParser()
    expect(parse('event: x\ndata: nope\n\n')).toEqual([])
  })
})
