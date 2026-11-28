import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The snapshot and id caches run on a real Redis. Performance builds its clients from REDIS_URL when
// their module loads, so Redis starts before the imports below run.
const { redis } = await vi.hoisted(async () => {
  const { startRedisTestContainer } = await import('@mes/testing')
  const redis = await startRedisTestContainer()
  process.env.REDIS_URL = redis.url
  return { redis }
})

import { cacheGet } from '../cache.js'
import { closeRedis, initRedis, redisClient } from '../redis.js'
import { withRequestMetrics } from '../request-metrics.js'
import { getActivePhysicalIds, getWorkCentersByIds } from './work-center.client.js'

const fetchMock = vi.fn()

const answer = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ data }) })
const idOf = (n: number) => n.toString(16).padStart(24, '0')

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
})

describe('getWorkCentersByIds', () => {
  it('reads cached snapshots from wc:{id} and fetches only the misses in one batch call, each cached for 300 s', async () => {
    const [cached, missed] = [idOf(1), idOf(2)]
    await redisClient.set(
      `wc:${cached}`,
      JSON.stringify({ _id: cached, name: 'Cached', type: 'physical' }),
    )
    fetchMock.mockResolvedValue(
      answer({ [missed]: { _id: missed, name: 'Missed', code: 'M', type: 'physical' } }),
    )

    const result = await getWorkCentersByIds([cached, missed])

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toMatch(/\/internal\/v1\/work-centers:batch$/)
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({ ids: [missed] })
    expect(result[cached]).toMatchObject({ name: 'Cached' })
    expect(result[missed]).toMatchObject({ name: 'Missed', code: 'M' })
    expect(await cacheGet(`wc:${missed}`)).toMatchObject({ name: 'Missed' })
    expect(await redisClient.ttl(`wc:${missed}`)).toBeGreaterThan(295)
    expect(await redisClient.ttl(`wc:${missed}`)).toBeLessThanOrEqual(300)
  })

  it('makes no call when every snapshot is cached', async () => {
    const id = idOf(1)
    await redisClient.set(`wc:${id}`, JSON.stringify({ _id: id, name: 'Cached' }))

    await getWorkCentersByIds([id])

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('answers null for an unknown id and does not cache it', async () => {
    const id = idOf(3)
    fetchMock.mockResolvedValue(answer({ [id]: null }))

    const result = await getWorkCentersByIds([id])

    expect(result).toEqual({ [id]: null })
    expect(await cacheGet(`wc:${id}`)).toBeNull()
  })

  it('sends 450 ids in chunks of at most 200, in parallel, and merges the answers', async () => {
    const ids = Array.from({ length: 450 }, (_, i) => idOf(i + 1))
    let inFlight = 0
    let maxInFlight = 0
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise(resolve => setTimeout(resolve, 20))
      inFlight--
      const chunk = (JSON.parse(String(init.body)) as { ids: string[] }).ids
      return answer(Object.fromEntries(chunk.map(id => [id, { _id: id, name: id }])))
    })

    const result = await getWorkCentersByIds(ids)

    const sizes = fetchMock.mock.calls.map(
      ([, init]) =>
        (JSON.parse(String((init as RequestInit).body)) as { ids: string[] }).ids.length,
    )
    expect(sizes.sort((a, b) => a - b)).toEqual([50, 200, 200])
    expect(maxInFlight).toBe(3)
    expect(Object.keys(result)).toHaveLength(450)
  })

  it('answers 503 when work-center has no such route (404), instead of an empty record', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) })

    await expect(getWorkCentersByIds([idOf(1)])).rejects.toMatchObject({
      statusCode: 503,
      message: 'error.work_center_unreachable',
    })
  })

  it('fails the whole call when one chunk fails', async () => {
    const ids = Array.from({ length: 250 }, (_, i) => idOf(i + 1))
    fetchMock
      .mockResolvedValueOnce(answer({}))
      .mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) })

    await expect(getWorkCentersByIds(ids)).rejects.toMatchObject({ statusCode: 503 })
  })

  it('answers 503 when work-center cannot be reached', async () => {
    fetchMock.mockRejectedValue(new Error('network'))

    await expect(getWorkCentersByIds([idOf(1)])).rejects.toMatchObject({
      statusCode: 503,
      message: 'error.work_center_unreachable',
    })
  })

  it('counts every HTTP attempt under work-center, a failed one too', async () => {
    const ids = Array.from({ length: 250 }, (_, i) => idOf(i + 1))
    fetchMock
      .mockResolvedValueOnce(answer({}))
      .mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) })

    const { metrics } = await withRequestMetrics(async () => {
      await getWorkCentersByIds(ids).catch(() => undefined)
    })

    expect(metrics.downstreamCalls).toEqual({ 'work-center': 2 })
  })
})

describe('getActivePhysicalIds', () => {
  it('caches the ids under wc-ids:v1:active-physical for 300 s; a second call makes no HTTP call', async () => {
    fetchMock.mockResolvedValue(answer([idOf(1), idOf(2)]))

    const first = await getActivePhysicalIds()
    const second = await getActivePhysicalIds()

    expect(first).toEqual([idOf(1), idOf(2)])
    expect(second).toEqual(first)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0]?.[0])).toMatch(
      /\/internal\/v1\/work-centers\/active-physical$/,
    )
    expect(await redisClient.ttl('wc-ids:v1:active-physical')).toBeGreaterThan(295)
  })

  it('caches an empty list too', async () => {
    fetchMock.mockResolvedValue(answer([]))

    await getActivePhysicalIds()
    await getActivePhysicalIds()

    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('answers 503 when work-center has no such route (404)', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) })

    await expect(getActivePhysicalIds()).rejects.toMatchObject({
      statusCode: 503,
      message: 'error.work_center_unreachable',
    })
  })
})
