import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// The wrappers run on a real Redis. Performance builds its clients from REDIS_URL when their
// module loads, so Redis starts before the imports below run.
const { redis } = await vi.hoisted(async () => {
  const { startRedisTestContainer } = await import('@mes/testing')
  const redis = await startRedisTestContainer()
  process.env.REDIS_URL = redis.url
  return { redis }
})

import { cacheDelPattern, cacheGet, cacheSet, cacheWrap, cacheWrapDedup } from './cache.js'
import { closeRedis, initRedis } from './redis.js'
import { withRequestMetrics } from './request-metrics.js'

beforeAll(async () => {
  await initRedis()
})

afterAll(async () => {
  await closeRedis()
  await redis.stop()
})

describe.each([
  ['cacheWrap', cacheWrap],
  ['cacheWrapDedup', cacheWrapDedup],
])('%s metrics', (name, wrap) => {
  it('counts a miss for the first read and a hit for the second', async () => {
    const key = `metrics:${name}:value`
    const first = await withRequestMetrics(() => wrap(key, 60, async () => ({ n: 1 })))
    const second = await withRequestMetrics(() => wrap(key, 60, async () => ({ n: 2 })))

    expect(first.result).toEqual({ n: 1 })
    expect(first.metrics).toMatchObject({ cacheHits: 0, cacheMisses: 1 })
    expect(second.result).toEqual({ n: 1 })
    expect(second.metrics).toMatchObject({ cacheHits: 1, cacheMisses: 0 })
  })

  it('counts a null result as a miss every time, because null is not cached', async () => {
    const key = `metrics:${name}:null`
    const first = await withRequestMetrics(() => wrap(key, 60, async () => null))
    const second = await withRequestMetrics(() => wrap(key, 60, async () => null))

    expect(first.metrics.cacheMisses).toBe(1)
    expect(second.metrics.cacheMisses).toBe(1)
  })
})

describe('cacheDelPattern', () => {
  it('deletes the keys of the pattern through the key prefix of the client, and only those', async () => {
    await cacheSet('pattern:v1:a', { n: 1 }, 60)
    await cacheSet('pattern:v1:b', { n: 2 }, 60)
    await cacheSet('pattern:other:c', { n: 3 }, 60)

    const deleted = await cacheDelPattern('pattern:v1:*')

    expect(deleted).toBe(2)
    expect(await cacheGet('pattern:v1:a')).toBeNull()
    expect(await cacheGet('pattern:v1:b')).toBeNull()
    expect(await cacheGet('pattern:other:c')).toEqual({ n: 3 })
  })
})
