import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// The wrappers run on a real Redis. Performance builds its clients from REDIS_URL when their
// module loads, so Redis starts before the imports below run.
const { redis } = await vi.hoisted(async () => {
  const { startRedisTestContainer } = await import('@mes/testing')
  const redis = await startRedisTestContainer()
  process.env.REDIS_URL = redis.url
  return { redis }
})

import { cacheWrap, cacheWrapDedup } from './cache.js'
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
