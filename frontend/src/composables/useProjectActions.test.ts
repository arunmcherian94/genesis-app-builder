import { beforeEach, describe, expect, it, vi } from 'vitest'

const apiFetch = vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>()
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return { ...actual, apiFetch: (path: string, init?: RequestInit) => apiFetch(path, init) }
})
vi.mock('@/lib/firebase', () => ({ auth: {}, db: {} }))

import { ApiError } from '@/lib/api'
import { useProjectActions } from './useProjectActions'

beforeEach(() => apiFetch.mockReset())

describe('useProjectActions', () => {
  it('create POSTs the body', async () => {
    apiFetch.mockResolvedValue({ id: 'p1' })
    const a = useProjectActions()
    const id = await a.create({ name: 'N', description: 'D', locationId: 'L1' })
    expect(id).toBe('p1')
    const [path, init] = apiFetch.mock.calls[0]!
    expect(path).toBe('/v1/projects')
    expect(init!.method).toBe('POST')
    expect(JSON.parse(init!.body as string)).toEqual({
      name: 'N',
      description: 'D',
      locationId: 'L1',
    })
  })

  it('rename PATCHes the id with the body', async () => {
    apiFetch.mockResolvedValue({})
    const a = useProjectActions()
    expect(await a.rename('p 1', { name: 'X' })).toBe(true)
    const [path, init] = apiFetch.mock.calls[0]!
    expect(path).toBe('/v1/projects/p%201')
    expect(init!.method).toBe('PATCH')
    expect(JSON.parse(init!.body as string)).toEqual({ name: 'X' })
  })

  it('remove DELETEs the id', async () => {
    apiFetch.mockResolvedValue(undefined)
    const a = useProjectActions()
    expect(await a.remove('p1')).toBe(true)
    expect(apiFetch).toHaveBeenCalledWith('/v1/projects/p1', { method: 'DELETE' })
  })

  it('exposes the problem detail and request ID, and returns false', async () => {
    apiFetch.mockRejectedValueOnce(
      new ApiError({
        status: 404,
        title: 'Not found',
        detail: 'No project with this ID.',
        requestId: 'r1',
      }),
    )
    const a = useProjectActions()
    expect(await a.remove('p1')).toBe(false)
    expect(a.error.value).toBe('No project with this ID. (request ID: r1)')
  })

  it('falls back to the title, and to a generic message for non-API errors', async () => {
    const a = useProjectActions()
    apiFetch.mockRejectedValueOnce(new ApiError({ status: 500, title: 'Server error' }))
    expect(await a.create({ name: 'N', locationId: 'L' })).toBeNull()
    expect(a.error.value).toBe('Server error')
    apiFetch.mockRejectedValueOnce(new Error('boom'))
    await a.create({ name: 'N', locationId: 'L' })
    expect(a.error.value).toBe('Something went wrong. Try again.')
  })

  it('toggles pending, ignores a second call meanwhile, and clears the error on the next try', async () => {
    let resolve!: (v: unknown) => void
    apiFetch.mockReturnValueOnce(new Promise((r) => (resolve = r)))
    const a = useProjectActions()
    a.error.value = 'old'
    const p = a.create({ name: 'N', locationId: 'L' })
    expect(a.pending.value).toBe(true)
    expect(a.error.value).toBeNull()
    expect(await a.create({ name: 'M', locationId: 'L' })).toBeNull()
    expect(apiFetch).toHaveBeenCalledTimes(1)
    resolve({ id: 'p9' })
    expect(await p).toBe('p9')
    expect(a.pending.value).toBe(false)
  })
})
