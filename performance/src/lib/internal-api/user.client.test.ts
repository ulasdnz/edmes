import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The name cache runs on a real Redis. Performance builds its clients from REDIS_URL when their
// module loads, so Redis starts before the imports below run.
const { redis } = await vi.hoisted(async () => {
  const { startRedisTestContainer } = await import('@mes/testing')
  const redis = await startRedisTestContainer()
  process.env.REDIS_URL = redis.url
  return { redis }
})

import { buildAuthContextCacheKey } from '@mes/auth'
import { __test__ as subscribers } from '../../jobs/subscribers.js'
import { closeRedis, initRedis, redisClient, sharedClient } from '../redis.js'
import { withRequestMetrics } from '../request-metrics.js'
import { getUserNames } from './user.client.js'

const fetchMock = vi.fn()

const answer = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ data }) })
const idOf = (n: number) => n.toString(16).padStart(24, '0')
const sentIds = (call: unknown[]) =>
  (JSON.parse(String((call[1] as RequestInit).body)) as { ids: string[] }).ids

// Answers every id it is asked for with the given name
const answerAll = (name: string, surname: (id: string) => string = () => 'S') =>
  fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
    const chunk = (JSON.parse(String(init.body)) as { ids: string[] }).ids
    return answer(Object.fromEntries(chunk.map(id => [id, { name, surname: surname(id) }])))
  })

const userHandlers = subscribers.streams['events.user'] as Record<
  string,
  (data: { userId: string }) => Promise<void>
>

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
  await sharedClient.flushall()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('getUserNames', () => {
  it('answers "Name Surname" for known ids and null for an unknown id', async () => {
    const [ada, grace, unknown] = [idOf(1), idOf(2), idOf(3)]
    fetchMock.mockResolvedValue(
      answer({
        [ada]: { name: 'Ada', surname: 'Lovelace' },
        [grace]: { name: 'Grace', surname: 'Hopper' },
        [unknown]: null,
      }),
    )

    const result = await getUserNames([ada, grace, unknown])

    expect(result).toEqual({ [ada]: 'Ada Lovelace', [grace]: 'Grace Hopper', [unknown]: null })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toMatch(/\/internal\/v1\/users\/names:batch$/)
    expect(init.method).toBe('POST')
    expect(sentIds(fetchMock.mock.calls[0])).toEqual([ada, grace, unknown])
  })

  it('caches each name under user-name:v1:{id} for 300 s and makes no call for the same ids again', async () => {
    const [ada, unknown] = [idOf(1), idOf(2)]
    fetchMock.mockResolvedValue(
      answer({ [ada]: { name: 'Ada', surname: 'Lovelace' }, [unknown]: null }),
    )

    await getUserNames([ada, unknown])
    expect(await redisClient.ttl(`user-name:v1:${ada}`)).toBeGreaterThan(295)
    expect(await redisClient.ttl(`user-name:v1:${ada}`)).toBeLessThanOrEqual(300)
    fetchMock.mockClear()

    const { result, metrics } = await withRequestMetrics(() => getUserNames([ada, unknown]))

    expect(fetchMock).not.toHaveBeenCalled()
    expect(result).toEqual({ [ada]: 'Ada Lovelace', [unknown]: null })
    expect(metrics.downstreamCalls.user ?? 0).toBe(0)
  })

  it('reads only the uncached ids and counts each HTTP attempt to user', async () => {
    const [cached, missed] = [idOf(1), idOf(2)]
    fetchMock.mockResolvedValue(answer({ [cached]: { name: 'Cached', surname: 'One' } }))
    await getUserNames([cached])
    fetchMock.mockReset()
    fetchMock.mockResolvedValue(answer({ [missed]: { name: 'Missed', surname: 'Two' } }))

    const { result, metrics } = await withRequestMetrics(() => getUserNames([cached, missed]))

    expect(result).toEqual({ [cached]: 'Cached One', [missed]: 'Missed Two' })
    expect(sentIds(fetchMock.mock.calls[0])).toEqual([missed])
    expect(metrics.downstreamCalls.user).toBe(1)
  })

  it('reads 1,200 uncached ids in 3 calls of at most 500, merging the answers', async () => {
    const ids = Array.from({ length: 1200 }, (_, i) => idOf(i + 1))
    answerAll('N', id => id.slice(-4))

    const result = await getUserNames(ids)

    const sizes = fetchMock.mock.calls.map(call => sentIds(call).length)
    expect(sizes.sort((a, b) => a - b)).toEqual([200, 500, 500])
    expect(Object.keys(result)).toHaveLength(1200)
    expect(result[idOf(1200)]).toBe('N 04b0')
  })

  it('sends exactly 500 ids in one call and de-duplicates ids first', async () => {
    const ids = Array.from({ length: 500 }, (_, i) => idOf(i + 1))
    answerAll('N')

    await getUserNames([...ids, ...ids])

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(sentIds(fetchMock.mock.calls[0])).toHaveLength(500)
  })

  it('answers an empty record and makes no call for no ids', async () => {
    expect(await getUserNames([])).toEqual({})
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('answers 503 when user has no such route (404), instead of an empty record', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) })

    await expect(getUserNames([idOf(1)])).rejects.toMatchObject({
      statusCode: 503,
      message: 'error.user_unreachable',
    })
  })

  it('fails the whole call when one chunk fails', async () => {
    const ids = Array.from({ length: 600 }, (_, i) => idOf(i + 1))
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      const chunk = (JSON.parse(String(init.body)) as { ids: string[] }).ids
      if (chunk.length === 100) return { ok: false, status: 500, json: async () => ({}) }
      return answer(Object.fromEntries(chunk.map(id => [id, { name: 'N', surname: 'S' }])))
    })

    await expect(getUserNames(ids)).rejects.toMatchObject({ message: 'error.user_unreachable' })
  })

  it('answers 503 when the fetch itself fails', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'))

    await expect(getUserNames([idOf(1)])).rejects.toMatchObject({ statusCode: 503 })
  })

  describe('invalidation by user events', () => {
    const cacheNames = async (ids: string[]) => {
      answerAll('Old', id => id.slice(-1))
      await getUserNames(ids)
      fetchMock.mockReset()
    }

    // scenario: user.client.getUserNames / edge cases / user.updated
    it('user.updated deletes user-name:v1:{userId} beside the auth-cache deletion; the others stay cached', async () => {
      const [changed, other] = [idOf(1), idOf(2)]
      await cacheNames([changed, other])
      await sharedClient.set(buildAuthContextCacheKey(changed), 'x')

      await userHandlers['user.updated']({ userId: changed })

      expect(await sharedClient.get(buildAuthContextCacheKey(changed))).toBeNull()
      expect(await redisClient.exists(`user-name:v1:${changed}`)).toBe(0)
      expect(await redisClient.exists(`user-name:v1:${other}`)).toBe(1)

      fetchMock.mockResolvedValue(answer({ [changed]: { name: 'New', surname: 'Name' } }))
      const result = await getUserNames([changed, other])

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(sentIds(fetchMock.mock.calls[0])).toEqual([changed])
      expect(result).toEqual({ [changed]: 'New Name', [other]: 'Old 2' })
    })

    // Ruling 14
    it('user.deleted deletes user-name:v1:{userId}; the others stay cached', async () => {
      const [gone, other] = [idOf(1), idOf(2)]
      await cacheNames([gone, other])

      await userHandlers['user.deleted']({ userId: gone })

      expect(await redisClient.exists(`user-name:v1:${gone}`)).toBe(0)
      expect(await redisClient.exists(`user-name:v1:${other}`)).toBe(1)
      fetchMock.mockResolvedValue(answer({ [gone]: null }))
      expect(await getUserNames([gone, other])).toEqual({ [gone]: null, [other]: 'Old 2' })
      expect(sentIds(fetchMock.mock.calls[0])).toEqual([gone])
    })
  })
})
