/**
 * Redis-backed cache utility with singleflight integration.
 *
 * Provides cache-aside pattern: get → miss → execute fn → set → return.
 * Combined with singleflight to prevent thundering herd on cold cache.
 *
 * Uses dependency injection: call `setupCache(redis, logger)` to create
 * cache functions bound to a specific Redis client and logger instance.
 */

import type { Redis } from 'ioredis'
import type { Logger } from 'winston'
import { singleflight } from './singleflight.js'

// KEYS: value, generation. ARGV: the generation read before the load, value, TTL in seconds.
const SET_IF_GENERATION = `
if (redis.call('GET', KEYS[2]) or '') == ARGV[1] then
  redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
end
`

export const setupCache = (redisClient: Redis, logger: Logger) => {
  const cacheGet = async <T>(key: string): Promise<T | null> => {
    try {
      const raw = await redisClient.get(key)
      if (raw === null) return null

      return JSON.parse(raw) as T
    } catch (error) {
      logger.warn('Cache GET failed, skipping cache', {
        event: 'cache.get.failed',
        key,
        error: (error as Error).message,
      })
      return null
    }
  }

  const cacheSet = async (key: string, value: unknown, ttlSeconds: number): Promise<void> => {
    try {
      const serialized = JSON.stringify(value)
      await redisClient.set(key, serialized, 'EX', ttlSeconds)
    } catch (error) {
      logger.warn('Cache SET failed, skipping cache', {
        event: 'cache.set.failed',
        key,
        error: (error as Error).message,
      })
    }
  }

  const cacheDel = async (key: string): Promise<void> => {
    try {
      await redisClient.del(key)
    } catch (error) {
      logger.warn('Cache DEL failed', {
        event: 'cache.del.failed',
        key,
        error: (error as Error).message,
      })
    }
  }

  const cacheDelPattern = async (pattern: string): Promise<number> => {
    try {
      let deleted = 0
      // ioredis adds keyPrefix to the keys of a command but not to the SCAN pattern, and SCAN
      // answers full keys, which del would prefix a second time
      const prefix = redisClient.options.keyPrefix ?? ''
      const stream = redisClient.scanStream({ match: `${prefix}${pattern}`, count: 100 })

      for await (const keys of stream) {
        const unprefixed = (keys as string[]).map(key =>
          key.startsWith(prefix) ? key.slice(prefix.length) : key,
        )
        if (unprefixed.length > 0) {
          deleted += await redisClient.del(...unprefixed)
        }
      }

      return deleted
    } catch (error) {
      logger.warn('Cache DEL pattern failed', {
        event: 'cache.del_pattern.failed',
        pattern,
        error: (error as Error).message,
      })
      return 0
    }
  }

  const cacheWrap = async <T>(key: string, ttl: number, fn: () => Promise<T>): Promise<T> => {
    const cached = await cacheGet<T>(key)
    if (cached !== null) return cached

    const result = await fn()

    if (result !== null && result !== undefined) {
      await cacheSet(key, result, ttl)
    }

    return result
  }

  const cacheWrapDedup = <T>(key: string, ttl: number, fn: () => Promise<T>): Promise<T> =>
    singleflight(key, () => cacheWrap(key, ttl, fn))

  // For a value that another process changes at its source and then invalidates. A plain DEL
  // races with a load that read the source before the change: the load caches what it read after
  // the DEL, and callers that start after the DEL join it. Each invalidation bumps the key's
  // generation, a load caches its value only while the generation is still the one read before
  // it started, and callers share a load only within one generation.
  const generationKey = (key: string) => `${key}:gen`

  const cacheInvalidate = async (key: string): Promise<void> => {
    try {
      await redisClient.multi().incr(generationKey(key)).del(key).exec()
    } catch (error) {
      logger.warn('Cache invalidate failed', {
        event: 'cache.invalidate.failed',
        key,
        error: (error as Error).message,
      })
    }
  }

  const cacheWrapVersioned = async <T>(
    key: string,
    ttl: number,
    fn: () => Promise<T>,
  ): Promise<T> => {
    let generation: string
    try {
      const [raw, current] = await redisClient.mget(key, generationKey(key))
      if (raw !== null) return JSON.parse(raw) as T
      generation = current ?? ''
    } catch (error) {
      logger.warn('Cache GET failed, skipping cache', {
        event: 'cache.get.failed',
        key,
        error: (error as Error).message,
      })
      return fn()
    }

    return singleflight(`${key}#${generation}`, async () => {
      const result = await fn()
      if (result !== null && result !== undefined) {
        try {
          await redisClient.eval(
            SET_IF_GENERATION,
            2,
            key,
            generationKey(key),
            generation,
            JSON.stringify(result),
            ttl,
          )
        } catch (error) {
          logger.warn('Cache SET failed, skipping cache', {
            event: 'cache.set.failed',
            key,
            error: (error as Error).message,
          })
        }
      }
      return result
    })
  }

  return {
    cacheGet,
    cacheSet,
    cacheDel,
    cacheDelPattern,
    cacheWrap,
    cacheWrapDedup,
    cacheInvalidate,
    cacheWrapVersioned,
  }
}
