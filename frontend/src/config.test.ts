import { describe, expect, it } from 'vitest'
import { parseEmulatorHost } from './config'

describe('parseEmulatorHost', () => {
  it('reads host:port and falls back to the default for a missing or bad part', () => {
    expect(parseEmulatorHost('localhost:9000')).toEqual({ host: 'localhost', port: 9000 })
    expect(parseEmulatorHost('localhost')).toEqual({ host: 'localhost', port: 8080 })
    expect(parseEmulatorHost('localhost:abc')).toEqual({ host: 'localhost', port: 8080 })
    expect(parseEmulatorHost(':9000')).toEqual({ host: '127.0.0.1', port: 9000 })
  })
})
