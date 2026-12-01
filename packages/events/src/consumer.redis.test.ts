import { REDIS_IMAGE } from '@mes/testing/images'
import { Redis } from 'ioredis'
import { GenericContainer, type StartedTestContainer } from 'testcontainers'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createStreamConsumer } from './consumer.js'
import { publishEvent } from './publish.js'
import type { StreamGap } from './types.js'

const STREAM = 'events.test'
const GROUP = 'test-group'

const logger = { info: () => {}, warn: () => {}, error: () => {} }

let container: StartedTestContainer
let redis: Redis

beforeAll(async () => {
  container = await new GenericContainer(REDIS_IMAGE).withExposedPorts(6379).start()
  redis = new Redis({ host: container.getHost(), port: container.getMappedPort(6379) })
}, 120_000)

afterAll(async () => {
  await redis?.quit()
  await container?.stop()
})

beforeEach(async () => {
  await redis.flushall()
  // Group starts at '0' so events published before start() are delivered.
  await redis.xgroup('CREATE', STREAM, GROUP, '0', 'MKSTREAM')
})

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await condition()) return
    await new Promise(r => setTimeout(r, 25))
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`)
}

async function pendingCount(): Promise<number> {
  const [count] = (await redis.xpending(STREAM, GROUP)) as [number, ...unknown[]]
  return count
}

describe('createStreamConsumer against real Redis', () => {
  it('retries a failed event while running, without a restart', async () => {
    let attempts = 0
    const consumer = createStreamConsumer({
      redis,
      group: GROUP,
      consumer: 'consumer-1',
      streams: {
        [STREAM]: {
          'foo.bar': async () => {
            attempts++
            if (attempts === 1) throw new Error('transient failure')
          },
        },
      },
      logger,
      pollIntervalMs: 20,
      reclaimMinIdleMs: 50,
      reclaimIntervalMs: 50,
    })

    await publishEvent(redis, STREAM, 'foo.bar', { x: 1 })
    const running = consumer.start()

    try {
      await waitFor(() => attempts >= 2)
      await waitFor(async () => (await pendingCount()) === 0)
    } finally {
      await consumer.stop()
      await running
    }

    expect(attempts).toBe(2)
  }, 15_000)

  it('dead-letters an event that keeps failing, without a restart', async () => {
    let attempts = 0
    const consumer = createStreamConsumer({
      redis,
      group: GROUP,
      consumer: 'consumer-1',
      streams: {
        [STREAM]: {
          'foo.bar': async () => {
            attempts++
            throw new Error('boom')
          },
        },
      },
      logger,
      pollIntervalMs: 20,
      reclaimMinIdleMs: 50,
      reclaimIntervalMs: 50,
      maxDeliveries: 3,
    })

    await publishEvent(redis, STREAM, 'foo.bar', { x: 1 })
    const running = consumer.start()

    try {
      await waitFor(async () => (await redis.xlen(`${STREAM}.dlq`)) === 1)
      await waitFor(async () => (await pendingCount()) === 0)
    } finally {
      await consumer.stop()
      await running
    }

    expect(attempts).toBe(3)
    const [[, fields]] = await redis.xrange(`${STREAM}.dlq`, '-', '+')
    const data = JSON.parse(fields[fields.indexOf('data') + 1])
    expect(data).toEqual(
      expect.objectContaining({
        originalStream: STREAM,
        data: { x: 1 },
        error: 'boom',
        deliveries: 3,
      }),
    )
  }, 15_000)

  it('takes over events left pending by a crashed peer while running', async () => {
    const handled: string[] = []

    // A peer reads the event and dies before ACKing it.
    await publishEvent(redis, STREAM, 'foo.bar', { x: 1 })
    await redis.xreadgroup('GROUP', GROUP, 'crashed-peer', 'COUNT', 10, 'STREAMS', STREAM, '>')

    const consumer = createStreamConsumer({
      redis,
      group: GROUP,
      consumer: 'consumer-1',
      streams: {
        [STREAM]: {
          'foo.bar': async (_data, type) => {
            handled.push(type)
          },
        },
      },
      logger,
      pollIntervalMs: 20,
      // Longer than the startup pass takes, so only the runtime pass can claim it.
      reclaimMinIdleMs: 300,
      reclaimIntervalMs: 50,
    })

    const running = consumer.start()

    try {
      await waitFor(async () => (await pendingCount()) === 0)
    } finally {
      await consumer.stop()
      await running
    }

    expect(handled).toEqual(['foo.bar'])
  }, 15_000)
})

describe('gap detection', () => {
  // An entry as a publisher writes it, with the fields gap detection reads
  const entry = (publisher: string, seq: number) =>
    redis.xadd(
      STREAM,
      '*',
      'type',
      'foo.bar',
      'data',
      '{}',
      'publisher',
      publisher,
      'seq',
      String(seq),
    )

  // A consumer that records what it handled and the gaps it reported
  function recording(options: Partial<Parameters<typeof createStreamConsumer>[0]> = {}) {
    const gaps: StreamGap[] = []
    const handled: number[] = []
    const consumer = createStreamConsumer({
      redis,
      group: GROUP,
      consumer: 'consumer-1',
      streams: { [STREAM]: { 'foo.bar': async () => void handled.push(handled.length + 1) } },
      logger,
      pollIntervalMs: 20,
      onGap: gap => void gaps.push(gap),
      ...options,
    })
    return { consumer, gaps, handled }
  }

  async function runUntil(consumer: ReturnType<typeof createStreamConsumer>, done: () => boolean) {
    const running = consumer.start()
    try {
      await waitFor(done)
      await waitFor(async () => (await pendingCount()) === 0)
    } finally {
      await consumer.stop()
      await running
    }
  }

  it('publishEvent adds the process publisher and a seq that grows per stream', async () => {
    await publishEvent(redis, STREAM, 'foo.bar', {})
    await publishEvent(redis, STREAM, 'foo.bar', {})
    await publishEvent(redis, 'events.other', 'foo.bar', {})
    const fieldsOf = async (stream: string) =>
      (await redis.xrange(stream, '-', '+')).map(([, f]) => ({
        publisher: f[f.indexOf('publisher') + 1],
        seq: Number(f[f.indexOf('seq') + 1]),
      }))
    const [a, b] = await fieldsOf(STREAM)
    const [c] = await fieldsOf('events.other')
    expect(a?.publisher).toMatch(/^[0-9a-f-]{36}$/)
    expect([a?.publisher, c?.publisher]).toEqual([b?.publisher, b?.publisher])
    expect(b?.seq).toBe((a?.seq as number) + 1)
    expect(c?.seq).toBeGreaterThanOrEqual(1)
  })

  it('reports a skipped seq as missed, and still handles both entries', async () => {
    await entry('p', 1)
    await entry('p', 3)
    const { consumer, gaps, handled } = recording()
    await runUntil(consumer, () => handled.length === 2)
    expect(gaps).toEqual([{ stream: STREAM, publisher: 'p', reason: 'missed', missed: 1 }])
  })

  it('takes the first entry after the start as no gap, and a second publisher as a restart', async () => {
    await entry('p', 7)
    await entry('q', 1)
    await entry('q', 2)
    const { consumer, gaps, handled } = recording()
    await runUntil(consumer, () => handled.length === 3)
    expect(gaps).toEqual([{ stream: STREAM, publisher: 'q', reason: 'publisher_restarted' }])
  })

  it('takes a redelivered entry as no gap', async () => {
    await entry('p', 1)
    await entry('p', 2)
    await entry('p', 3)
    let failedOnce = false
    let calls = 0
    const { consumer, gaps } = recording({
      streams: {
        [STREAM]: {
          'foo.bar': async () => {
            calls++
            if (calls === 2 && !failedOnce) {
              failedOnce = true
              throw new Error('transient failure')
            }
          },
        },
      },
      reclaimMinIdleMs: 50,
      reclaimIntervalMs: 50,
    })
    await runUntil(consumer, () => calls >= 4)
    expect(gaps).toEqual([])
  }, 15_000)

  it('reports a dead-lettered entry as a gap', async () => {
    await entry('p', 1)
    const { consumer, gaps } = recording({
      streams: {
        [STREAM]: {
          'foo.bar': async () => {
            throw new Error('boom')
          },
        },
      },
      reclaimMinIdleMs: 50,
      reclaimIntervalMs: 50,
      maxDeliveries: 2,
    })
    await runUntil(consumer, () => gaps.length > 0)
    expect(gaps).toEqual([{ stream: STREAM, publisher: 'p', reason: 'dead_lettered' }])
  }, 15_000)

  it('reports entries trimmed before the consumer read them as missed', async () => {
    await entry('p', 1)
    const { consumer, gaps, handled } = recording({ pollIntervalMs: 1_000 })
    const running = consumer.start()
    try {
      await waitFor(() => handled.length === 1)
      // Published and trimmed at once, so the consumer never reads the entries in between
      const multi = redis.multi()
      for (let seq = 2; seq <= 30; seq++) {
        multi.xadd(
          STREAM,
          '*',
          'type',
          'foo.bar',
          'data',
          '{}',
          'publisher',
          'p',
          'seq',
          String(seq),
        )
      }
      multi.xtrim(STREAM, 'MAXLEN', 5)
      await multi.exec()
      await waitFor(() => handled.length === 6)
    } finally {
      await consumer.stop()
      await running
    }
    expect(gaps).toEqual([{ stream: STREAM, publisher: 'p', reason: 'missed', missed: 24 }])
  }, 15_000)

  it('never reports entries without a publisher and a seq', async () => {
    await redis.xadd(STREAM, '*', 'type', 'foo.bar', 'data', '{}')
    await redis.xadd(STREAM, '*', 'type', 'foo.bar', 'data', '{}')
    const { consumer, gaps, handled } = recording()
    await runUntil(consumer, () => handled.length === 2)
    expect(gaps).toEqual([])
  })
})
