import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { withRequestMetrics } from '../request-metrics.js'
import { getActiveOperators } from './operators.client.js'

const fetchMock = vi.fn()

const answer = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ data }) })
const idOf = (n: number) => n.toString(16).padStart(24, '0')

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('getActiveOperators', () => {
  it('sends 450 ids in chunks of at most 200 and merges the results', async () => {
    const ids = Array.from({ length: 450 }, (_, i) => idOf(i + 1))
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      const chunk = (JSON.parse(String(init.body)) as { workCenterIds: string[] }).workCenterIds
      return answer(
        Object.fromEntries(
          chunk.map(id => [
            id,
            [{ operatorId: idOf(99), checkedInAt: '2026-11-23T03:00:00.000Z' }],
          ]),
        ),
      )
    })

    const result = await getActiveOperators(ids)

    const sizes = fetchMock.mock.calls.map(
      ([, init]) =>
        (JSON.parse(String((init as RequestInit).body)) as { workCenterIds: string[] })
          .workCenterIds.length,
    )
    expect(sizes.sort((a, b) => a - b)).toEqual([50, 200, 200])
    expect(String(fetchMock.mock.calls[0]?.[0])).toMatch(/\/internal\/v1\/operators\/active:batch$/)
    expect(Object.keys(result)).toHaveLength(450)
    expect(result[idOf(1)]).toEqual([
      { operatorId: idOf(99), checkedInAt: new Date('2026-11-23T03:00:00.000Z') },
    ])
  })

  it('asks for a duplicate id once, instead of failing on the 400 of the route', async () => {
    const id = idOf(1)
    fetchMock.mockResolvedValue(answer({ [id]: [] }))

    await getActiveOperators([id, id])

    expect(JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body))).toEqual({
      workCenterIds: [id],
    })
  })

  it('is not cached: a second call makes the HTTP call again', async () => {
    const id = idOf(1)
    fetchMock.mockResolvedValue(answer({ [id]: [] }))

    await getActiveOperators([id])
    await getActiveOperators([id])

    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('answers 503 on a 404 and when one chunk fails', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) })
    await expect(getActiveOperators([idOf(1)])).rejects.toMatchObject({
      statusCode: 503,
      message: 'error.work_center_unreachable',
    })

    fetchMock.mockReset()
    fetchMock
      .mockResolvedValueOnce(answer({}))
      .mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) })
    const ids = Array.from({ length: 250 }, (_, i) => idOf(i + 1))
    await expect(getActiveOperators(ids)).rejects.toMatchObject({ statusCode: 503 })
  })

  it('counts every HTTP attempt under work-center', async () => {
    const ids = Array.from({ length: 250 }, (_, i) => idOf(i + 1))
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      const chunk = (JSON.parse(String(init.body)) as { workCenterIds: string[] }).workCenterIds
      return answer(Object.fromEntries(chunk.map(id => [id, []])))
    })

    const { metrics } = await withRequestMetrics(async () => {
      await getActiveOperators(ids)
    })

    expect(metrics.downstreamCalls).toEqual({ 'work-center': 2 })
  })
})
