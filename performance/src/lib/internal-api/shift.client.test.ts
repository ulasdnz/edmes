import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The shift cache runs on a real Redis. Performance builds its clients from REDIS_URL when their
// module loads, so Redis starts before the imports below run.
const { redis } = await vi.hoisted(async () => {
  const { startRedisTestContainer } = await import('@mes/testing')
  const redis = await startRedisTestContainer()
  process.env.REDIS_URL = redis.url
  return { redis }
})

import { closeRedis, initRedis, redisClient } from '../redis.js'
import { withRequestMetrics } from '../request-metrics.js'
import {
  currentShiftsKnown,
  forgetCurrentShifts,
  getShiftOccurrences,
  getShifts,
} from './shift.client.js'

const fetchMock = vi.fn()

const answer = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ data }) })
const idOf = (n: number) => n.toString(16).padStart(24, '0')
const SHIFT_ID = 'ffffffffffffffffffffffff'

const occurrence = (startedAt: Date, endsAt: Date) => ({
  shiftId: SHIFT_ID,
  name: 'Morning',
  startedAt: startedAt.toISOString(),
  endsAt: endsAt.toISOString(),
})

// A shift that started 1 hour ago and ends in `endsInMs`
const runningShift = (endsInMs: number) => {
  const now = Date.now()
  return {
    current: occurrence(new Date(now - 3_600_000), new Date(now + endsInMs)),
    previous: occurrence(new Date(now - 12 * 3_600_000), new Date(now - 3_600_000)),
  }
}

beforeAll(async () => {
  await initRedis()
})

afterAll(async () => {
  await closeRedis()
  await redis.stop()
})

beforeEach(async () => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  await redisClient.flushall()
})

afterEach(() => {
  vi.unstubAllGlobals()
  forgetCurrentShifts()
})

describe('currentShiftsKnown', () => {
  it('keeps each current shift read until it ends, then drops it', async () => {
    const [a, b] = [idOf(1), idOf(2)]
    const longer = runningShift(3 * 3_600_000)
    fetchMock.mockResolvedValue(answer({ [a]: runningShift(3_600_000), [b]: longer }))
    const now = Date.now()
    await getShifts([a, b], new Date(now))

    expect(currentShiftsKnown(new Date(now))).toHaveLength(2)
    const later = currentShiftsKnown(new Date(now + 2 * 3_600_000))

    // b's own end, from the answer, not from a second read of the clock
    expect(later.map(s => s.endsAt.toISOString())).toEqual([longer.current.endsAt])
    // a's shift was dropped, not only left out of that answer
    expect(currentShiftsKnown(new Date(now))).toHaveLength(1)
  })

  it('forgets a work center read again without a current shift', async () => {
    const id = idOf(1)
    fetchMock.mockResolvedValueOnce(answer({ [id]: runningShift(3_600_000) }))
    const now = Date.now()
    await getShifts([id], new Date(now))
    expect(currentShiftsKnown(new Date(now))).toHaveLength(1)

    // Its shift was removed from its calendar: read again, it has none now
    fetchMock.mockResolvedValueOnce(answer({ [id]: { current: null, previous: null } }))
    await redisClient.flushall()
    await getShifts([id], new Date(now))

    expect(currentShiftsKnown(new Date(now))).toEqual([])
  })
})

describe('getShifts', () => {
  it('caches each work center under shift:v1:{id}; a second call within the lifetime makes no HTTP call', async () => {
    const id = idOf(1)
    fetchMock.mockResolvedValue(answer({ [id]: runningShift(3 * 3_600_000) }))
    const at = new Date()

    const first = await getShifts([id], at)
    const second = await getShifts([id], at)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toMatch(/\/internal\/v1\/work-centers\/shifts:batch$/)
    expect(JSON.parse(String(init.body))).toEqual({ workCenterIds: [id], at: at.toISOString() })
    expect(second).toEqual(first)
    expect(first[id]?.current?.startedAt).toBeInstanceOf(Date)
    expect(first[id]?.previous?.endsAt).toBeInstanceOf(Date)
  })

  it('fetches only the work centers that are not cached', async () => {
    const [a, b] = [idOf(1), idOf(2)]
    fetchMock.mockResolvedValueOnce(answer({ [a]: runningShift(3_600_000) }))
    await getShifts([a], new Date())
    fetchMock.mockResolvedValueOnce(answer({ [b]: runningShift(3_600_000) }))

    await getShifts([a, b], new Date())

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(JSON.parse(String((fetchMock.mock.calls[1]?.[1] as RequestInit).body))).toMatchObject({
      workCenterIds: [b],
    })
  })

  it('expires the entry at current.endsAt when the shift ends in 2 minutes', async () => {
    const id = idOf(1)
    fetchMock.mockResolvedValue(answer({ [id]: runningShift(120_000) }))

    await getShifts([id], new Date())

    const ttl = await redisClient.ttl(`shift:v1:${id}`)
    expect(ttl).toBeGreaterThan(115)
    expect(ttl).toBeLessThanOrEqual(120)
  })

  it('keeps the entry 300 s when the shift ends in 3 hours', async () => {
    const id = idOf(1)
    fetchMock.mockResolvedValue(answer({ [id]: runningShift(3 * 3_600_000) }))

    await getShifts([id], new Date())

    const ttl = await redisClient.ttl(`shift:v1:${id}`)
    expect(ttl).toBeGreaterThan(295)
    expect(ttl).toBeLessThanOrEqual(300)
  })

  it('does not cache an answer without a current shift', async () => {
    const id = idOf(1)
    fetchMock.mockResolvedValue(answer({ [id]: { current: null, previous: null } }))

    await getShifts([id], new Date())
    await getShifts([id], new Date())

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(await redisClient.exists(`shift:v1:${id}`)).toBe(0)
  })

  it('treats a cached entry whose shift does not cover `at` as a miss', async () => {
    const id = idOf(1)
    fetchMock.mockResolvedValue(answer({ [id]: runningShift(3_600_000) }))
    await getShifts([id], new Date())

    await getShifts([id], new Date(Date.now() + 2 * 3_600_000))

    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('sends 450 ids in chunks of at most 200', async () => {
    const ids = Array.from({ length: 450 }, (_, i) => idOf(i + 1))
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      const chunk = (JSON.parse(String(init.body)) as { workCenterIds: string[] }).workCenterIds
      return answer(Object.fromEntries(chunk.map(id => [id, { current: null, previous: null }])))
    })

    const result = await getShifts(ids, new Date())

    const sizes = fetchMock.mock.calls.map(
      ([, init]) =>
        (JSON.parse(String((init as RequestInit).body)) as { workCenterIds: string[] })
          .workCenterIds.length,
    )
    expect(sizes.sort((a, b) => a - b)).toEqual([50, 200, 200])
    expect(Object.keys(result)).toHaveLength(450)
  })

  it('asks for a duplicate id once, instead of failing on the 400 of the route', async () => {
    const id = idOf(1)
    fetchMock.mockResolvedValue(answer({ [id]: runningShift(3_600_000) }))

    await getShifts([id, id], new Date())

    expect(JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body))).toMatchObject({
      workCenterIds: [id],
    })
  })

  it('answers 503 on a 404 and when one chunk fails', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) })
    await expect(getShifts([idOf(1)], new Date())).rejects.toMatchObject({
      statusCode: 503,
      message: 'error.work_center_unreachable',
    })

    fetchMock.mockReset()
    fetchMock
      .mockResolvedValueOnce(answer({}))
      .mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) })
    const ids = Array.from({ length: 250 }, (_, i) => idOf(i + 1))
    await expect(getShifts(ids, new Date())).rejects.toMatchObject({ statusCode: 503 })
  })

  it('counts every HTTP attempt under work-center, and a cache hit makes none', async () => {
    const id = idOf(1)
    fetchMock.mockResolvedValue(answer({ [id]: runningShift(3_600_000) }))

    const { metrics } = await withRequestMetrics(async () => {
      await getShifts([id], new Date())
      await getShifts([id], new Date())
    })

    expect(metrics.downstreamCalls).toEqual({ 'work-center': 1 })
  })
})

describe('getShiftOccurrences', () => {
  const from = new Date('2026-11-16T00:00:00.000Z')
  const to = new Date('2026-11-17T00:00:00.000Z')

  it('is not cached: every call makes one call per chunk', async () => {
    const id = idOf(1)
    const wire = occurrence(
      new Date('2026-11-16T03:00:00.000Z'),
      new Date('2026-11-16T11:00:00.000Z'),
    )
    fetchMock.mockResolvedValue(answer({ [id]: [wire] }))

    const first = await getShiftOccurrences([id], from, to)
    await getShiftOccurrences([id], from, to)

    expect(fetchMock).toHaveBeenCalledTimes(2)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toMatch(/\/internal\/v1\/work-centers\/shift-occurrences:batch$/)
    expect(JSON.parse(String(init.body))).toEqual({
      workCenterIds: [id],
      from: from.toISOString(),
      to: to.toISOString(),
    })
    expect(first[id]).toEqual([
      {
        shiftId: SHIFT_ID,
        name: 'Morning',
        startedAt: new Date('2026-11-16T03:00:00.000Z'),
        endsAt: new Date('2026-11-16T11:00:00.000Z'),
      },
    ])
  })

  it('sends 450 ids in chunks of at most 200', async () => {
    const ids = Array.from({ length: 450 }, (_, i) => idOf(i + 1))
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      const chunk = (JSON.parse(String(init.body)) as { workCenterIds: string[] }).workCenterIds
      return answer(Object.fromEntries(chunk.map(id => [id, []])))
    })

    const result = await getShiftOccurrences(ids, from, to)

    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(Object.keys(result)).toHaveLength(450)
  })

  it('asks for a duplicate id once, instead of failing on the 400 of the route', async () => {
    const id = idOf(1)
    fetchMock.mockResolvedValue(answer({ [id]: [] }))

    await getShiftOccurrences([id, id], from, to)

    expect(JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body))).toMatchObject({
      workCenterIds: [id],
    })
  })

  it('answers 503 on a 404 instead of an empty record', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) })

    await expect(getShiftOccurrences([idOf(1)], from, to)).rejects.toMatchObject({
      statusCode: 503,
      message: 'error.work_center_unreachable',
    })
  })
})
