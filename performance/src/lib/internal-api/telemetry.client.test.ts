import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../config/index.js', () => ({
  config: {
    INTERNAL_API_TELEMETRY: 'http://telemetry.test',
    INTERNAL_API_TOKEN: 'test-internal-api-token-at-least-32-chars',
  },
}))

vi.mock('@mes/core', async importOriginal => ({
  ...(await importOriginal<typeof import('@mes/core')>()),
  getTraceId: () => 'trace-1',
}))

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

import { withRequestMetrics } from '../request-metrics.js'
import { sliceLimits } from '../slices.js'
import { producedSummary, speedSummary, summariesBatch } from './telemetry.client.js'

const fetchMock = vi.fn()

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('producedSummary', () => {
  it('POSTs windows as ISO strings and returns parsed data', async () => {
    const payload = {
      windows: [
        {
          from: '2026-04-01T00:00:00.000Z',
          to: '2026-04-01T00:10:00.000Z',
          value: 50,
          qualityFlags: [],
        },
      ],
      total: 50,
    }
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: payload }),
    })

    const result = await producedSummary('tag-1', [
      { from: new Date('2026-04-01T00:00:00.000Z'), to: new Date('2026-04-01T00:10:00.000Z') },
    ])

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://telemetry.test/internal/v1/historian/tag-1/produced-summary')
    expect((init as RequestInit).method).toBe('POST')
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({
      windows: [{ from: '2026-04-01T00:00:00.000Z', to: '2026-04-01T00:10:00.000Z' }],
    })
    expect(result).toEqual(payload)
  })

  it('returns null when telemetry does not know the tag', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) })
    const result = await producedSummary('tag-1', [
      { from: new Date('2026-04-01T00:00:00.000Z'), to: new Date('2026-04-01T00:10:00.000Z') },
    ])
    expect(result).toBeNull()
  })

  it('reports telemetry as unreachable instead of returning no produced count', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) })

    await expect(
      producedSummary('tag-1', [
        { from: new Date('2026-04-01T00:00:00.000Z'), to: new Date('2026-04-01T00:10:00.000Z') },
      ]),
    ).rejects.toMatchObject({ statusCode: 503, message: 'error.telemetry_unreachable' })
  })

  it('reports telemetry as unreachable when the request cannot reach it', async () => {
    fetchMock.mockRejectedValue(new Error('network'))

    await expect(
      producedSummary('tag-1', [
        { from: new Date('2026-04-01T00:00:00.000Z'), to: new Date('2026-04-01T00:10:00.000Z') },
      ]),
    ).rejects.toMatchObject({ statusCode: 503, message: 'error.telemetry_unreachable' })
  })
})

describe('speedSummary', () => {
  it('POSTs windows and returns parsed data', async () => {
    const payload = {
      windows: [
        {
          from: '2026-04-01T00:00:00.000Z',
          to: '2026-04-01T00:10:00.000Z',
          durationMs: 600_000,
          timeWeightedAverage: 15,
          valueArea: 9_000_000,
          sampleCount: 1,
        },
      ],
      total: { durationMs: 600_000, timeWeightedAverage: 15, valueArea: 9_000_000 },
    }
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: payload }),
    })

    const result = await speedSummary('tag-1', [
      { from: new Date('2026-04-01T00:00:00.000Z'), to: new Date('2026-04-01T00:10:00.000Z') },
    ])

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://telemetry.test/internal/v1/historian/tag-1/speed-summary')
    expect((init as RequestInit).method).toBe('POST')
    expect(result).toEqual(payload)
  })
})

describe('summariesBatch', () => {
  const W = { from: new Date('2026-04-01T00:00:00.000Z'), to: new Date('2026-04-01T01:00:00.000Z') }
  const requests = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ tagId: `tag-${i}`, produced: [W] }))
  const bodyOf = (call: unknown[]) =>
    JSON.parse(String((call[1] as RequestInit).body)) as { items: Array<{ tagId: string }> }

  // Answers each request as telemetry would: one entry per tagId of its body
  const answerPerItem = () =>
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => ({
        data: Object.fromEntries(
          (JSON.parse(String(init.body)) as { items: Array<{ tagId: string }> }).items.map(i => [
            i.tagId,
            { latest: null },
          ]),
        ),
      }),
    }))

  it('POSTs the items with windows as ISO strings and returns the parsed record', async () => {
    const data = {
      'tag-1': { produced: { windows: [], total: 0 }, device: { status: 'online' } },
      'tag-2': null,
      'tag-3': { error: { code: 'historian.counter_only' } },
    }
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ data }) })

    const result = await summariesBatch([
      { tagId: 'tag-1', produced: [W], speed: [W], latest: true, device: true },
      { tagId: 'tag-2', latest: true },
      { tagId: 'tag-3', produced: [W] },
    ])

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://telemetry.test/internal/v1/historian/summaries:batch')
    expect((init as RequestInit).method).toBe('POST')
    const window = { from: '2026-04-01T00:00:00.000Z', to: '2026-04-01T01:00:00.000Z' }
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({
      items: [
        { tagId: 'tag-1', produced: [window], speed: [window], latest: true, device: true },
        { tagId: 'tag-2', latest: true },
        { tagId: 'tag-3', produced: [window] },
      ],
    })
    expect(result).toEqual(data)
  })

  // One call carries up to 200 tags of up to 500 windows: building its body in one turn holds the loop
  it("[HIGH] builds a call's items in slices: waiting work runs before the call is sent", async () => {
    const measured = { ...sliceLimits }
    sliceLimits.ms = 0
    const order: string[] = []
    answerPerItem()
    const answer = fetchMock.getMockImplementation() as (...args: unknown[]) => unknown
    fetchMock.mockImplementation((...args: unknown[]) => {
      order.push('call')
      return answer(...args)
    })
    setImmediate(() => order.push('waiting work'))

    try {
      const result = await summariesBatch(requests(3))
      expect(Object.keys(result)).toHaveLength(3)
    } finally {
      Object.assign(sliceLimits, measured)
    }
    expect(order).toEqual(['waiting work', 'call'])
    expect(bodyOf(fetchMock.mock.calls[0] as unknown[]).items).toHaveLength(3)
  })

  it('sends 200 items as one call', async () => {
    answerPerItem()

    const result = await summariesBatch(requests(200))

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(Object.keys(result)).toHaveLength(200)
  })

  it('splits 450 items into calls of 200, 200 and 50 sent in parallel and merges the results', async () => {
    const release: Array<() => void> = []
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise(resolve => {
          release.push(() =>
            resolve({
              ok: true,
              status: 200,
              json: async () => ({
                data: Object.fromEntries(
                  (JSON.parse(String(init.body)) as { items: Array<{ tagId: string }> }).items.map(
                    i => [i.tagId, { latest: null }],
                  ),
                ),
              }),
            }),
          )
        }),
    )

    const pending = summariesBatch(requests(450))
    // All three are in flight before any answers
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
    for (const fn of release) fn()
    const result = await pending

    expect(fetchMock.mock.calls.map(call => bodyOf(call).items.length)).toEqual([200, 200, 50])
    expect(Object.keys(result)).toHaveLength(450)
    expect(result['tag-0']).toEqual({ latest: null })
    expect(result['tag-449']).toEqual({ latest: null })
  })

  it('fails the whole call when one chunk fails', async () => {
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: {} }) })
      .mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) })

    await expect(summariesBatch(requests(250))).rejects.toMatchObject({
      message: 'error.telemetry_unreachable',
    })
  })

  it('fails the call when the batch route answers 404, instead of reading it as no tags', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) })

    await expect(summariesBatch(requests(3))).rejects.toMatchObject({
      statusCode: 503,
      message: 'error.telemetry_unreachable',
      cause: 'HTTP 404',
    })
  })

  it('fails the whole call when one chunk answers 404', async () => {
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: {} }) })
      .mockResolvedValueOnce({ ok: false, status: 404, json: async () => ({}) })

    await expect(summariesBatch(requests(250))).rejects.toMatchObject({
      message: 'error.telemetry_unreachable',
    })
  })

  it('answers an empty record without a call for no items', async () => {
    expect(await summariesBatch([])).toEqual({})
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('counts each chunk as one telemetry call', async () => {
    answerPerItem()

    const { metrics } = await withRequestMetrics(async () => {
      await summariesBatch(requests(450))
    })

    expect(metrics.downstreamCalls).toEqual({ telemetry: 3 })
  })
})

describe('request metrics', () => {
  it('counts every HTTP attempt, also a failed one, under telemetry', async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { windows: [] } }),
      })
      .mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) })

    const { metrics } = await withRequestMetrics(async () => {
      await producedSummary('tag-1', []).catch(() => undefined)
      await producedSummary('tag-1', []).catch(() => undefined)
    })

    expect(metrics.downstreamCalls).toEqual({ telemetry: 2 })
  })
})
