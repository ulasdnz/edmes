/**
 * Redis-backed cache utility — thin wrapper over @mes/cache.
 *
 * Binds the shared cache functions to this service's Redis client and logger.
 * Key format: ioredis uses `keyPrefix: 'performance:'`,
 * so a key like `state:abc123` becomes `performance:state:abc123` in Redis.
 */

import { setupCache } from '@mes/cache'
import { logger } from './logger.js'
import { redisClient, sharedClient } from './redis.js'
import { countCache } from './request-metrics.js'

const cache = setupCache(redisClient, logger)
const shared = setupCache(sharedClient, logger)

export const { cacheGet, cacheSet, cacheDel, cacheDelPattern } = cache

// A request that is answered without calling fn is a hit; only a non-null cached value answers
// it, so the wrapper counts a miss exactly when it calls fn
const counted =
  (wrap: typeof cache.cacheWrap): typeof cache.cacheWrap =>
  async (key, ttl, fn) => {
    let missed = false
    const result = await wrap(key, ttl, () => {
      missed = true
      return fn()
    })
    countCache(!missed)
    return result
  }

export const cacheWrap = counted(cache.cacheWrap)
export const cacheWrapDedup = counted(cache.cacheWrapDedup)
export const {
  cacheWrapVersioned: sharedCacheWrapVersioned,
  cacheInvalidate: sharedCacheInvalidate,
  cacheDel: sharedCacheDel,
} = shared
