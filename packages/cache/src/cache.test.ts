import { REDIS_IMAGE } from '@mes/testing'
import type { Redis } from 'ioredis'
import { GenericContainer, type StartedTestContainer } from 'testcontainers'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Logger } from 'winston'
import { setupCache } from './cache.js'
import { createRedisClient } from './redis.js'

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger

let container: StartedTestContainer
let client: Redis
let cache: ReturnType<typeof setupCache>

beforeAll(async () => {
  container = await new GenericContainer(REDIS_IMAGE).withExposedPorts(6379).start()
  client = createRedisClient(`redis://127.0.0.1:${container.getMappedPort(6379)}`, {
    name: 'test',
    logger,
  })
  await client.connect()
  cache = setupCache(client, logger)
})

afterAll(async () => {
  await client?.quit()
  await container?.stop()
})

// A load that answers once the test lets it, so a test can invalidate while it is under way
const heldLoad = <T>(value: T) => {
  let release!: () => void
  const released = new Promise<void>(resolve => {
    release = resolve
  })
  let started!: () => void
  const running = new Promise<void>(resolve => {
    started = resolve
  })
  const load = vi.fn(async () => {
    started()
    await released
    return value
  })
  return { load, running, release }
}

describe('cacheWrapVersioned', () => {
  it('caches the loaded value until the key is invalidated', async () => {
    const key = 'versioned:plain'
    expect(await cache.cacheWrapVersioned(key, 60, async () => ({ n: 1 }))).toEqual({ n: 1 })
    expect(await cache.cacheWrapVersioned(key, 60, async () => ({ n: 2 }))).toEqual({ n: 1 })

    await cache.cacheInvalidate(key)

    expect(await cache.cacheWrapVersioned(key, 60, async () => ({ n: 3 }))).toEqual({ n: 3 })
  })

  it('does not cache a null result', async () => {
    const key = 'versioned:null'
    const load = vi.fn(async () => null)
    await cache.cacheWrapVersioned(key, 60, load)
    await cache.cacheWrapVersioned(key, 60, load)
    expect(load).toHaveBeenCalledTimes(2)
  })

  // The source changed after the load read it: caching what the load read would keep the change
  // out of every reader until the TTL ran out
  it('does not cache a value loaded before an invalidation', async () => {
    const key = 'versioned:stale'
    const stale = heldLoad({ version: 'before' })
    const first = cache.cacheWrapVersioned(key, 60, stale.load)
    await stale.running
    await cache.cacheInvalidate(key)
    stale.release()
    expect(await first).toEqual({ version: 'before' })

    expect(await cache.cacheWrapVersioned(key, 60, async () => ({ version: 'after' }))).toEqual({
      version: 'after',
    })
  })

  // A caller that starts after the invalidation must see the change, so it cannot share a load
  // that started before it
  it('does not let a caller that starts after an invalidation join a load from before it', async () => {
    const key = 'versioned:join'
    const stale = heldLoad({ version: 'before' })
    const first = cache.cacheWrapVersioned(key, 60, stale.load)
    await stale.running
    await cache.cacheInvalidate(key)

    const second = cache.cacheWrapVersioned(key, 60, async () => ({ version: 'after' }))
    stale.release()

    expect(await first).toEqual({ version: 'before' })
    expect(await second).toEqual({ version: 'after' })
  })

  it('shares one load between callers that start together', async () => {
    const key = 'versioned:shared'
    const held = heldLoad({ n: 1 })
    const callers = Array.from({ length: 5 }, () => cache.cacheWrapVersioned(key, 60, held.load))
    await held.running
    held.release()
    expect(await Promise.all(callers)).toEqual(Array(5).fill({ n: 1 }))
    expect(held.load).toHaveBeenCalledTimes(1)
  })

  it('keeps the key prefix of the client for the value and its generation', async () => {
    const prefixed = createRedisClient(`redis://127.0.0.1:${container.getMappedPort(6379)}`, {
      name: 'prefixed',
      keyPrefix: 'svc:',
      logger,
    })
    await prefixed.connect()
    try {
      const prefixedCache = setupCache(prefixed, logger)
      await prefixedCache.cacheWrapVersioned('versioned:prefix', 60, async () => ({ n: 1 }))
      await prefixedCache.cacheInvalidate('versioned:prefix')
      expect(await client.exists('svc:versioned:prefix')).toBe(0)
      expect(await client.get('svc:versioned:prefix:gen')).toBe('1')
      await prefixedCache.cacheWrapVersioned('versioned:prefix', 60, async () => ({ n: 2 }))
      expect(await client.get('svc:versioned:prefix')).toBe('{"n":2}')
    } finally {
      await prefixed.quit()
    }
  })

  it('loads without the cache while Redis is unreachable', async () => {
    const down = createRedisClient('redis://127.0.0.1:1', { name: 'down', logger })
    try {
      const downCache = setupCache(down, logger)
      expect(
        await downCache.cacheWrapVersioned('versioned:down', 60, async () => ({ n: 1 })),
      ).toEqual({ n: 1 })
      await expect(downCache.cacheInvalidate('versioned:down')).resolves.toBeUndefined()
    } finally {
      down.disconnect()
    }
  })
})
