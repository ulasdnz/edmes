import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from 'vitest'

// The passes are cached on a real Redis. Performance builds its clients from REDIS_URL when their
// module loads, so Redis starts before the imports below run.
const { redis } = await vi.hoisted(async () => {
  const { startRedisTestContainer } = await import('@mes/testing')
  const redis = await startRedisTestContainer()
  process.env.REDIS_URL = redis.url
  return { redis }
})

import type { AuthUser } from '@mes/auth'
import { CustomError } from '@mes/core'
import { Redis } from 'ioredis'
import { SYSTEM_IDENTITY } from '../../constants/identity.js'
import { forgetCurrentShifts, getShifts } from '../../lib/internal-api/shift.client.js'
import { logger } from '../../lib/logger.js'
import { closeRedis, initRedis, redisClient } from '../../lib/redis.js'
import * as requestMetrics from '../../lib/request-metrics.js'
import { withRequestMetrics } from '../../lib/request-metrics.js'
import { sliceLimits } from '../../lib/slices.js'
import { type MonitoringRange, resolveRange } from '../monitoring/range.js'
import { readWorkCenters } from '../monitoring/work-centers.service.js'
import { bootstrapSystemReasons } from '../reason/reason.bootstrap.js'
import {
  countBased,
  counterOf,
  type Floor,
  occurrence,
  oid,
  rawJob,
  stubFloor,
} from './_test-floor.js'
import { KeptPass } from './kept-pass.model.js'
import { dropAllKept } from './kept-passes.js'
import type { OeeContext, PassRequest } from './oee.compute.js'
import * as oeeCompute from './oee.compute.js'
import * as oeeLoad from './oee.load.js'
import { calculate } from './oee.service.js'
import {
  getPasses,
  type PassOutcome,
  type PassPart,
  passBatches,
  passLoadLimits,
  passTtlSeconds,
} from './pass.cache.js'

const PARTS: PassPart[] = ['summary', 'timeline', 'buckets', 'detail']
const at = (hhmm: string, day = '15') => new Date(`2026-01-${day}T${hhmm}:00.000Z`)

// The current shift 06:00–14:00 measured to 10:00: a live period
const shiftRequest = (workCenterId: string, over: Partial<PassRequest> = {}): PassRequest => ({
  workCenterId,
  from: at('06:00'),
  to: at('10:00'),
  end: at('14:00'),
  step: 'hour',
  variant: 'full',
  ...over,
})

// A closed period: its `to` is its end, in the past
const closedRequest = (workCenterId: string, over: Partial<PassRequest> = {}) =>
  shiftRequest(workCenterId, { to: at('14:00'), end: at('14:00'), step: null, ...over })

// The key a part of the pass is stored under, with the service's prefix
const storedKey = (r: PassRequest, part: PassPart) =>
  `performance:pass:v3:${r.workCenterId}:${r.variant}:${
    r.step === null ? 'none' : typeof r.step === 'string' ? r.step : `s${r.step.seconds}`
  }:${r.from.toISOString()}:${r.to.toISOString()}:${r.end.toISOString()}:${part}`

const logged = (spy: MockInstance, event: string) =>
  spy.mock.calls.filter(c => (c[1] as Record<string, unknown> | undefined)?.event === event)

const outcomesOf = (requests: PassRequest[], answer: Map<PassRequest, PassOutcome>) =>
  requests.map(r => answer.get(r))

// A raw client sees the keys as Redis stores them, prefix included
let raw: Redis
let floor: Floor

function seed(n: number): string[] {
  const ids = Array.from({ length: n }, oid)
  for (const id of ids) {
    floor.workCenters.set(id, { snapshot: countBased(id), jobs: [rawJob(id, at('05:00'), null)] })
  }
  return ids
}

beforeAll(async () => {
  await initRedis()
  raw = new Redis(redis.url)
})

afterAll(async () => {
  raw.disconnect()
  await closeRedis()
  await redis.stop()
})

beforeEach(async () => {
  floor = stubFloor()
  await redisClient.flushall()
  await bootstrapSystemReasons()
})

afterEach(() => {
  passTtlSeconds.live = 30
  passTtlSeconds.closed = 60
  // Each test's floor has its own shifts: the reserve starts from none read
  forgetCurrentShifts()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('getPasses', () => {
  it('[HIGH] ten concurrent calls for the same 10 requests compute 10 passes in one load', async () => {
    const ids = seed(10)
    const loads = vi.spyOn(oeeLoad, 'loadContexts')
    const info = vi.spyOn(logger, 'info')

    const answers = await Promise.all(
      Array.from({ length: 10 }, () => {
        const requests = ids.map(id => shiftRequest(id))
        return withRequestMetrics(async () =>
          outcomesOf(requests, await getPasses(requests, PARTS)),
        )
      }),
    )

    expect(loads).toHaveBeenCalledOnce()
    expect(loads.mock.calls[0]?.[0]).toHaveLength(10)
    expect(answers.reduce((sum, a) => sum + a.metrics.passes, 0)).toBe(10)
    expect(logged(info, 'oee.loaded')).toHaveLength(1)
    for (const { result } of answers) {
      expect(result.every(o => o?.ok)).toBe(true)
      expect(result).toEqual(answers[0]?.result)
    }
  })

  it('reads every needed key with one MGET and writes the four parts of each pass with one pipeline', async () => {
    const requests = seed(10).map(id => shiftRequest(id))
    const mget = vi.spyOn(redisClient, 'mget')
    const pipeline = vi.spyOn(redisClient, 'pipeline')
    const counted = vi.spyOn(requestMetrics, 'countPass')

    await getPasses(requests, PARTS)

    expect(mget).toHaveBeenCalledOnce()
    expect(mget.mock.calls[0]?.[0]).toEqual(
      requests.flatMap(r => PARTS.map(p => storedKey(r, p).replace('performance:', ''))),
    )
    expect(pipeline).toHaveBeenCalledOnce()
    expect(counted).toHaveBeenCalledWith(10)
    // pass:v3:{workCenterId}:{variant}:{step}:{fromIso}:{toIso}:{endIso}:{part} under the prefix
    expect((await raw.keys('performance:pass:v3:*')).sort()).toEqual(
      requests.flatMap(r => PARTS.map(p => storedKey(r, p))).sort(),
    )
  })

  it('a second call within 30 s computes no pass and answers the same parts from Redis', async () => {
    const ids = seed(10)
    const loads = vi.spyOn(oeeLoad, 'loadContexts')
    const firstRequests = ids.map(id => shiftRequest(id))
    const first = await withRequestMetrics(async () =>
      outcomesOf(firstRequests, await getPasses(firstRequests, PARTS)),
    )

    const secondRequests = ids.map(id => shiftRequest(id))
    const second = await withRequestMetrics(async () =>
      outcomesOf(secondRequests, await getPasses(secondRequests, PARTS)),
    )

    expect(first.metrics.passes).toBe(10)
    expect(second.metrics.passes).toBe(0)
    expect(second.metrics.cacheHits).toBe(10)
    expect(loads).toHaveBeenCalledOnce()
    expect(second.result).toEqual(first.result)
  })

  it('computes the passes again once their lifetime is over', async () => {
    passTtlSeconds.live = 2
    const requests = seed(10).map(id => shiftRequest(id))
    await getPasses(requests, PARTS)
    // Redis times each key's lifetime from its own SET, so the pipeline's keys expire one by one
    const keys = requests.flatMap(r => PARTS.map(p => storedKey(r, p)))
    expect(await raw.exists(...keys)).toBe(40)

    await vi.waitFor(async () => expect(await raw.exists(...keys)).toBe(0), {
      timeout: 5_000,
      interval: 100,
    })
    const again = await withRequestMetrics(() => getPasses(requests, PARTS))

    expect(again.metrics.passes).toBe(10)
  })

  it('[HIGH] B asking for 5–15 while A still loads 1–10 waits for 5–10 and loads only 11–15', async () => {
    const ids = seed(15)
    const loads = vi.spyOn(oeeLoad, 'loadContexts')
    const info = vi.spyOn(logger, 'info')
    let release = () => {}
    floor.gate = new Promise<void>(resolve => {
      release = resolve
    })

    const aRequests = ids.slice(0, 10).map(id => shiftRequest(id))
    const a = withRequestMetrics(() => getPasses(aRequests, PARTS))
    await vi.waitFor(() => expect(loads).toHaveBeenCalledTimes(1))
    const bRequests = ids.slice(4, 15).map(id => shiftRequest(id))
    const b = withRequestMetrics(() => getPasses(bRequests, PARTS))
    await vi.waitFor(() => expect(loads).toHaveBeenCalledTimes(2))
    floor.gate = null
    release()
    const [aAnswer, bAnswer] = await Promise.all([a, b])

    expect(loads.mock.calls[0]?.[0].map(r => r.workCenterId)).toEqual(ids.slice(0, 10))
    expect(loads.mock.calls[1]?.[0].map(r => r.workCenterId)).toEqual(ids.slice(10, 15))
    expect(aAnswer.metrics.passes).toBe(10)
    expect(bAnswer.metrics.passes).toBe(5)
    expect(logged(info, 'oee.loaded')).toHaveLength(2)
    // B's passes for 5–10 are the ones A computed
    expect(outcomesOf(bRequests.slice(0, 6), bAnswer.result)).toEqual(
      outcomesOf(aRequests.slice(4, 10), aAnswer.result),
    )
    expect([...bAnswer.result.values()].every(o => o.ok)).toBe(true)
  })

  it('asking only summary reads only the summary keys and answers only that part', async () => {
    const requests = seed(3).map(id => shiftRequest(id))
    await getPasses(requests, PARTS)
    const mget = vi.spyOn(redisClient, 'mget')

    const answer = await withRequestMetrics(() => getPasses(requests, ['summary']))

    expect(mget).toHaveBeenCalledOnce()
    expect(mget.mock.calls[0]?.[0]).toEqual(
      requests.map(r => storedKey(r, 'summary').replace('performance:', '')),
    )
    expect(answer.metrics.passes).toBe(0)
    for (const outcome of answer.result.values()) {
      expect(outcome.ok && Object.keys(outcome.parts)).toEqual(['summary'])
    }
  })

  it('computes again a pass whose asked parts are not all in Redis', async () => {
    const requests = seed(3).map(id => shiftRequest(id))
    await getPasses(requests, PARTS)
    await raw.del(storedKey(requests[0] as PassRequest, 'detail'))
    const loads = vi.spyOn(oeeLoad, 'loadContexts')

    const answer = await withRequestMetrics(() => getPasses(requests, ['summary', 'detail']))

    expect(answer.metrics.passes).toBe(1)
    expect(loads.mock.calls[0]?.[0]).toEqual([requests[0]])
    expect([...answer.result.values()].every(o => o.ok && o.parts.detail)).toBe(true)
  })

  it('answers two requests naming the same pass from one computation', async () => {
    const [id] = seed(1) as [string]
    const [r1, r2] = [shiftRequest(id), shiftRequest(id)]

    const answer = await withRequestMetrics(() => getPasses([r1, r2], PARTS))

    expect(answer.metrics.passes).toBe(1)
    expect(answer.result.get(r1)).toEqual(answer.result.get(r2))
  })
})

describe('getPasses keys and lifetimes', () => {
  it('keeps a pass over a live period 30 s', async () => {
    const [id] = seed(1) as [string]
    const request = shiftRequest(id)

    await getPasses([request], PARTS)

    for (const part of PARTS) {
      const ttl = await raw.ttl(storedKey(request, part))
      expect(ttl).toBeGreaterThan(25)
      expect(ttl).toBeLessThanOrEqual(30)
    }
  })

  it.each([
    ['previous shift', closedRequest],
    [
      'yesterday',
      (id: string) =>
        shiftRequest(id, { from: at('00:00', '14'), to: at('00:00'), end: at('00:00') }),
    ],
    [
      'a past from/to',
      (id: string) => closedRequest(id, { from: at('07:00'), to: at('08:00'), end: at('08:00') }),
    ],
  ])('keeps a pass over a closed period (%s) 60 s', async (_name, build) => {
    const [id] = seed(1) as [string]
    const request = build(id)

    await getPasses([request], PARTS)

    for (const part of PARTS) {
      const ttl = await raw.ttl(storedKey(request, part))
      expect(ttl).toBeGreaterThan(55)
      expect(ttl).toBeLessThanOrEqual(60)
    }
  })

  it('gives two viewers in the same 30 s one key, and a viewer after the boundary another', async () => {
    const [id] = seed(1) as [string]
    const shifts = {
      current: {
        shiftId: 'f'.repeat(24),
        name: 'Morning',
        startedAt: at('06:00'),
        endsAt: at('14:00'),
      },
      previous: null,
    }
    const requestAt = (now: string) => {
      const range = resolveRange('currentShift', new Date(now), shifts)
      if (!range) throw new Error('no range')
      return shiftRequest(id, { from: range.from, to: range.to, end: range.end })
    }

    const first = await withRequestMetrics(() =>
      getPasses([requestAt('2026-01-15T07:42:11.000Z')], PARTS),
    )
    const second = await withRequestMetrics(() =>
      getPasses([requestAt('2026-01-15T07:42:29.000Z')], PARTS),
    )
    const third = await withRequestMetrics(() =>
      getPasses([requestAt('2026-01-15T07:42:31.000Z')], PARTS),
    )

    expect([first.metrics.passes, second.metrics.passes, third.metrics.passes]).toEqual([1, 0, 1])
  })

  it('stores two passes with the same from, to and step but different ends under two keys (Ruling 21)', async () => {
    const [id] = seed(1) as [string]
    const shift = shiftRequest(id, { from: at('00:00'), end: at('08:00') })
    const today = shiftRequest(id, { from: at('00:00'), end: at('00:00', '16') })

    const answer = await withRequestMetrics(() => getPasses([shift, today], PARTS))

    expect(answer.metrics.passes).toBe(2)
    for (const part of PARTS) {
      expect(await raw.exists(storedKey(shift, part))).toBe(1)
      expect(await raw.exists(storedKey(today, part))).toBe(1)
    }
  })
})

describe('getPasses failures (Ruling 20)', () => {
  it('answers a pass that cannot be computed with its error, caches nothing of it, and still answers the others', async () => {
    const [known] = seed(1) as [string]
    const unknown = oid()
    const requests = [shiftRequest(known), shiftRequest(unknown)]
    const loads = vi.spyOn(oeeLoad, 'loadContexts')

    const first = await withRequestMetrics(() => getPasses(requests, PARTS))
    const failed = first.result.get(requests[1] as PassRequest)

    expect(first.result.get(requests[0] as PassRequest)?.ok).toBe(true)
    expect(failed?.ok).toBe(false)
    expect(failed?.ok === false && failed.error).toMatchObject({
      statusCode: 404,
      message: 'error.not_found',
    })
    expect(first.metrics.passes).toBe(1)
    expect(await raw.keys(`performance:pass:v3:${unknown}:*`)).toEqual([])

    const second = await withRequestMetrics(() => getPasses(requests, PARTS))

    expect(second.metrics.passes).toBe(0)
    expect(loads).toHaveBeenCalledTimes(2)
    expect(loads.mock.calls[1]?.[0].map(r => r.workCenterId)).toEqual([unknown])
    expect(second.result.get(requests[1] as PassRequest)?.ok).toBe(false)
  })

  it('a failed telemetry call fails only the passes that read telemetry', async () => {
    const [running] = seed(1) as [string]
    const idle = oid()
    floor.workCenters.set(idle, { snapshot: countBased(idle), jobs: [] })
    floor.failing.set('/internal/v1/historian/summaries:batch', 503)
    const requests = [shiftRequest(running), shiftRequest(idle)]

    const answer = await withRequestMetrics(() => getPasses(requests, PARTS))
    const [read, notRead] = outcomesOf(requests, answer.result)

    expect(read?.ok === false && read.error).toMatchObject({
      statusCode: 503,
      message: 'error.telemetry_unreachable',
    })
    expect(notRead?.ok && notRead.parts.summary?.oee?.status).toBe('no_context')
    expect(answer.metrics.passes).toBe(1)
    expect(await raw.keys(`performance:pass:v3:${running}:*`)).toEqual([])
    expect(await raw.keys(`performance:pass:v3:${idle}:*`)).toHaveLength(4)
  })

  it('a failed load fails its passes, its waiters get the same error, and nothing of it is served later', async () => {
    const ids = seed(3)
    floor.failing.set('/internal/v1/job-order-windows:batch', 503)
    const loads = vi.spyOn(oeeLoad, 'loadContexts')
    const mget = vi.spyOn(redisClient, 'mget')
    let release = () => {}
    floor.gate = new Promise<void>(resolve => {
      release = resolve
    })

    const loading = ids.map(id => shiftRequest(id))
    const a = getPasses(loading, PARTS)
    await vi.waitFor(() => expect(loads).toHaveBeenCalledTimes(1))
    const waiting = ids.map(id => shiftRequest(id))
    const b = getPasses(waiting, PARTS)
    // Once B's MGET has answered, B waits on A's passes
    await vi.waitFor(() =>
      expect(mget.mock.settledResults.filter(r => r.type === 'fulfilled')).toHaveLength(2),
    )
    floor.gate = null
    release()
    const [aAnswer, bAnswer] = await Promise.all([a, b])

    expect(loads).toHaveBeenCalledOnce()
    loading.forEach((r, i) => {
      const loaderOutcome = aAnswer.get(r)
      const waiterOutcome = bAnswer.get(waiting[i] as PassRequest)
      expect(loaderOutcome?.ok === false && loaderOutcome.error).toMatchObject({
        statusCode: 503,
        message: 'error.production_unreachable',
      })
      expect(waiterOutcome?.ok === false && waiterOutcome.error).toBe(
        loaderOutcome?.ok === false && loaderOutcome.error,
      )
    })
    expect(await raw.keys('performance:pass:v3:*')).toEqual([])

    floor.failing.clear()
    const again = await withRequestMetrics(() =>
      getPasses(
        ids.map(id => shiftRequest(id)),
        PARTS,
      ),
    )

    expect(loads).toHaveBeenCalledTimes(2)
    expect(again.metrics.passes).toBe(3)
    expect([...again.result.values()].every(o => o.ok)).toBe(true)
  })
})

describe('getPasses cache faults (Ruling 23)', () => {
  it('a write that throws is a warning: the computed parts are answered, to a waiter too, and nothing stays in flight', async () => {
    const ids = seed(3)
    const warn = vi.spyOn(logger, 'warn')
    vi.spyOn(redisClient, 'pipeline').mockImplementationOnce(() => {
      throw new Error('pipeline unavailable')
    })
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      const [loader, waiter] = await Promise.all(
        [0, 1].map(() =>
          withRequestMetrics(() =>
            getPasses(
              ids.map(id => shiftRequest(id)),
              PARTS,
            ),
          ),
        ),
      )
      // An unhandled rejection is reported once the microtasks of the call have run
      await new Promise(resolve => setImmediate(resolve))

      for (const answer of [loader, waiter]) {
        expect([...answer.result.values()].every(o => o.ok && o.parts.detail)).toBe(true)
      }
      expect((loader?.metrics.passes ?? 0) + (waiter?.metrics.passes ?? 0)).toBe(3)
      expect(logged(warn, 'oee.pass_cache.write_failed')).toHaveLength(1)
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }

    // Nothing was cached and nothing is left in flight, so the passes are computed again
    const again = await withRequestMetrics(() =>
      getPasses(
        ids.map(id => shiftRequest(id)),
        PARTS,
      ),
    )
    expect(again.metrics.passes).toBe(3)
  })

  it('an unparsable cached part is a miss for its pass alone, which is computed again and overwritten', async () => {
    const requests = seed(3).map(id => shiftRequest(id))
    await getPasses(requests, PARTS)
    const broken = storedKey(requests[1] as PassRequest, 'summary')
    await raw.set(broken, '{"oee": not json', 'EX', 30)
    const loads = vi.spyOn(oeeLoad, 'loadContexts')

    const answer = await withRequestMetrics(() => getPasses(requests, ['summary', 'detail']))

    expect([...answer.result.values()].every(o => o.ok && o.parts.summary && o.parts.detail)).toBe(
      true,
    )
    // The other two passes come from Redis: only the broken one is loaded and computed
    expect(answer.metrics.passes).toBe(1)
    expect(loads.mock.calls[0]?.[0]).toEqual([requests[1]])
    expect(JSON.parse((await raw.get(broken)) as string)).toMatchObject({
      from: requests[1]?.from.toISOString(),
    })
  })
})

describe('getPasses in chunks of measured weight (Ruling 33)', () => {
  const measured = { ...passLoadLimits }
  afterEach(() => {
    Object.assign(passLoadLimits, measured)
  })

  // A plant day, closed: one work center-day each
  const dayRequest = (workCenterId: string) =>
    closedRequest(workCenterId, {
      from: at('00:00'),
      to: at('00:00', '16'),
      end: at('00:00', '16'),
    })

  it('[HIGH] requests heavier than the bound load in chunks no heavier than it, each written before the next loads, with the outcomes of one load', async () => {
    const ids = seed(10)
    const requests = ids.map(id => shiftRequest(id))
    const whole = outcomesOf(requests, await getPasses(requests, PARTS))
    await redisClient.flushall()

    // A request weighs a sixth of a day (06:00 to 10:00): three a chunk
    passLoadLimits.workCenterDays = 0.5
    const load = oeeLoad.loadContexts
    const written: number[] = []
    const loads = vi.spyOn(oeeLoad, 'loadContexts').mockImplementation(async (chunk, options) => {
      written.push((await raw.keys('performance:pass:v3:*')).length)
      return load(chunk, options)
    })
    const pipeline = vi.spyOn(redisClient, 'pipeline')
    const again = requests.map(r => ({ ...r }))
    const answer = await withRequestMetrics(async () =>
      outcomesOf(again, await getPasses(again, PARTS)),
    )

    expect(loads.mock.calls.map(c => c[0].length)).toEqual([3, 3, 3, 1])
    for (const [chunk] of loads.mock.calls) {
      expect(chunk.reduce((sum, r) => sum + oeeLoad.workCenterDaysOf(r), 0)).toBeLessThanOrEqual(
        0.5,
      )
    }
    // Before each chunk loads, the chunks before it are in Redis, four parts a pass
    expect(written).toEqual([0, 12, 24, 36])
    expect(pipeline).toHaveBeenCalledTimes(4)
    expect(answer.metrics.passes).toBe(10)
    expect(answer.result).toEqual(whole)
  })

  it('[HIGH] 460 work centers over a whole day, the heaviest short range (today), stay one load', async () => {
    const requests = seed(460).map(dayRequest)
    const loads = vi.spyOn(oeeLoad, 'loadContexts')

    const answer = await getPasses(requests, ['summary'])

    expect(loads).toHaveBeenCalledOnce()
    expect(outcomesOf(requests, answer).every(o => o?.ok)).toBe(true)
  })

  it('[HIGH] a chunk whose load fails fails its passes as an outage; the chunks before it are written, the chunks after it never load and fail with the same outage', async () => {
    passLoadLimits.workCenterDays = 0.5
    const requests = seed(10).map(id => shiftRequest(id))
    const load = oeeLoad.loadContexts
    let call = 0
    const loads = vi.spyOn(oeeLoad, 'loadContexts').mockImplementation(async (chunk, options) => {
      if (++call === 2) throw new CustomError(503, 'error.production_unreachable')
      return load(chunk, options)
    })

    const outcomes = outcomesOf(requests, await getPasses(requests, PARTS))

    expect(loads).toHaveBeenCalledTimes(2)
    expect(outcomes.map(o => o?.ok)).toEqual([true, true, true, ...Array(7).fill(false)])
    const failure = outcomes[3]?.ok === false && outcomes[3].error
    for (const failed of outcomes.slice(3)) {
      expect(failed).toMatchObject({
        ok: false,
        outage: true,
        error: expect.objectContaining({ message: 'error.production_unreachable' }),
      })
      expect(failed?.ok === false && failed.error).toBe(failure)
    }
    expect(await raw.keys('performance:pass:v3:*')).toHaveLength(3 * 4)
  })

  it("[HIGH] a chunk whose passes fail for their tag's failed summaries call is an outage too: the chunks after it never load", async () => {
    passLoadLimits.workCenterDays = 0.5
    const requests = seed(10).map(id => shiftRequest(id))
    const load = oeeLoad.loadContexts
    let call = 0
    const loads = vi.spyOn(oeeLoad, 'loadContexts').mockImplementation(async (chunk, options) => {
      if (++call === 2) floor.failing.set('/internal/v1/historian/summaries:batch', 503)
      return load(chunk, options)
    })

    const outcomes = outcomesOf(requests, await getPasses(requests, PARTS))

    expect(loads).toHaveBeenCalledTimes(2)
    expect(outcomes.map(o => o?.ok)).toEqual([true, true, true, ...Array(7).fill(false)])
    for (const failed of outcomes.slice(3)) {
      expect(failed).toMatchObject({
        ok: false,
        outage: true,
        error: expect.objectContaining({ message: 'error.telemetry_unreachable' }),
      })
    }
  })

  it('yields the event loop between chunks, also after a chunk that had nothing to write', async () => {
    passLoadLimits.workCenterDays = 0.5
    const requests = seed(4).map(id => shiftRequest(id))
    const order: string[] = []
    let call = 0
    vi.spyOn(oeeLoad, 'loadContexts').mockImplementation(async chunk => {
      order.push(`load ${++call}`)
      if (call > 1) throw new CustomError(503, 'error.production_unreachable')
      // Something else waiting for the event loop while the first chunk's passes fail at once, each
      // for itself as an unknown work center's does: no outage, and nothing to write
      setImmediate(() => order.push('waiting work'))
      return new Map(
        chunk.map(r => [r, { workCenter: null, telemetry: {} } as unknown as OeeContext]),
      )
    })

    await getPasses(requests, PARTS)

    expect(order).toEqual(['load 1', 'waiting work', 'load 2'])
  })
})

// A chunk of a long range computes for seconds: other requests, run-mode samples and readiness checks
// must not wait for all of it (docs/performance/monitoring-baseline.md, "Event-loop holds")
describe('getPasses in slices of the event loop', () => {
  const measured = { ...sliceLimits }
  afterEach(() => {
    Object.assign(sliceLimits, measured)
  })

  it("[HIGH] lets waiting work run between a chunk's passes, not only after the last", async () => {
    // A slice of 0 ms: every check yields, so the order says where the checks are
    sliceLimits.ms = 0
    const requests = seed(10).map(id => shiftRequest(id))
    const order: string[] = []
    const compute = oeeCompute.computePass
    vi.spyOn(oeeCompute, 'computePass').mockImplementation((context, request) => {
      if (order.length === 0) setImmediate(() => order.push('waiting work'))
      order.push('pass')
      return compute(context, request)
    })

    const answer = await getPasses(requests, PARTS)

    expect(outcomesOf(requests, answer).every(o => o?.ok)).toBe(true)
    expect(order.filter(o => o === 'pass')).toHaveLength(10)
    expect(order.indexOf('waiting work')).toBeGreaterThan(0)
    expect(order.indexOf('waiting work')).toBeLessThan(order.lastIndexOf('pass'))
  })

  it("[HIGH] lets waiting work run between the passes' cache writes, which serialise each part", async () => {
    sliceLimits.ms = 0
    const requests = seed(10).map(id => shiftRequest(id))
    const order: string[] = []
    const compute = oeeCompute.computePass
    let computed = 0
    vi.spyOn(oeeCompute, 'computePass').mockImplementation((context, request) => {
      // Queued once the last pass is computed: only the writes come after it
      if (++computed === requests.length) setImmediate(() => order.push('waiting work'))
      return compute(context, request)
    })
    const pipeline = redisClient.pipeline.bind(redisClient)
    vi.spyOn(redisClient, 'pipeline').mockImplementation(() => {
      const p = pipeline()
      const set = p.set.bind(p)
      vi.spyOn(p, 'set').mockImplementation(((...args: Parameters<typeof set>) => {
        order.push('set')
        return set(...args)
      }) as typeof p.set)
      return p
    })

    await getPasses(requests, PARTS)

    expect(order.filter(o => o === 'set')).toHaveLength(40)
    expect(order.indexOf('waiting work')).toBeGreaterThanOrEqual(0)
    expect(order.indexOf('waiting work')).toBeLessThan(order.lastIndexOf('set'))
    // Written whole all the same
    expect(await raw.keys('performance:pass:v3:*')).toHaveLength(40)
  })

  it('answers exactly what one unsliced load answers', async () => {
    sliceLimits.ms = 1_000_000
    const ids = seed(10)
    const unsliced = ids.map(id => shiftRequest(id))
    const whole = outcomesOf(unsliced, await getPasses(unsliced, PARTS))
    expect(whole.every(o => o?.ok)).toBe(true)
    await redisClient.flushall()
    sliceLimits.ms = 0
    const requests = ids.map(id => shiftRequest(id))
    expect(outcomesOf(requests, await getPasses(requests, PARTS))).toEqual(whole)
  })
})

describe('getPasses under one weight limit for the whole process (Ruling 40)', () => {
  const measured = { ...passLoadLimits }
  afterEach(() => {
    Object.assign(passLoadLimits, measured)
  })

  // A plant day, closed: one work center-day each
  const dayRequests = (n: number) =>
    seed(n).map(id =>
      closedRequest(id, { from: at('00:00'), to: at('00:00', '16'), end: at('00:00', '16') }),
    )

  // Every load records when it starts and when its contexts are back. A load whose name is held waits
  // until the test lets it go, and one whose name fails throws once let go. `most` is the most the
  // loads held at once, all of them and those of work centers not in `lane`.
  function watchLoads(
    names: Map<string, string>,
    held: Set<string>,
    fails = new Set<string>(),
    lane = new Set<string>(),
  ) {
    const load = oeeLoad.loadContexts
    const events: string[] = []
    const gates = new Map<string, () => void>()
    const chunks = new Map<string, number>()
    // Each load's chunks' weights, in work center-days, in the order they loaded
    const weights = new Map<string, number[]>()
    const holding = { history: 0, total: 0 }
    const most = { history: 0, total: 0 }
    vi.spyOn(oeeLoad, 'loadContexts').mockImplementation(async (chunk, options) => {
      const name = names.get(chunk[0]?.workCenterId as string) as string
      const n = (chunks.get(name) ?? 0) + 1
      chunks.set(name, n)
      const weight = chunk.reduce((sum, r) => sum + oeeLoad.workCenterDaysOf(r), 0)
      weights.set(name, [...(weights.get(name) ?? []), weight])
      const history = !lane.has(chunk[0]?.workCenterId as string)
      holding.total += weight
      if (history) holding.history += weight
      most.total = Math.max(most.total, holding.total)
      most.history = Math.max(most.history, holding.history)
      const label = held.has(`${name}${n}`) || fails.has(`${name}${n}`) ? `${name}${n}` : name
      events.push(`start ${label}`)
      try {
        if (held.has(label)) await new Promise<void>(resolve => gates.set(label, resolve))
        if (fails.has(label)) throw new CustomError(503, 'error.production_unreachable')
        return await load(chunk, options)
      } finally {
        holding.total -= weight
        if (history) holding.history -= weight
        events.push(`end ${label}`)
      }
    })
    const letGo = async (label: string) => {
      await vi.waitFor(() => expect(gates.has(label)).toBe(true))
      gates.get(label)?.()
    }
    return { events, letGo, weights, most }
  }

  const named = (entries: Array<[string, PassRequest[]]>) =>
    new Map(entries.flatMap(([name, requests]) => requests.map(r => [r.workCenterId, name])))

  const namedIds = (entries: Array<[string, string[]]>) =>
    new Map(entries.flatMap(([name, ids]) => ids.map(id => [id, name])))

  const idsOf = (requests: PassRequest[]) => requests.map(r => r.workCenterId)

  // Long enough for a load that could start to have started: its MGET answered and then some
  const settle = () => new Promise(resolve => setTimeout(resolve, 100))

  it('[HIGH] two loads whose weights together exceed the bound run one after the other, in arrival order', async () => {
    passLoadLimits.workCenterDays = 3
    const a = dayRequests(3)
    const b = dayRequests(3)
    const { events, letGo } = watchLoads(
      named([
        ['A', a],
        ['B', b],
      ]),
      new Set(['A1']),
    )

    const first = getPasses(a, PARTS)
    await vi.waitFor(() => expect(events).toEqual(['start A1']))
    const second = getPasses(b, PARTS)
    await settle()

    expect(events).toEqual(['start A1'])
    await letGo('A1')
    const answers = await Promise.all([first, second])

    expect(events).toEqual(['start A1', 'end A1', 'start B', 'end B'])
    for (const answer of answers) expect([...answer.values()].every(o => o.ok)).toBe(true)
  })

  it('[HIGH] a load that would fit beside the running one waits while a heavier one arrived before it', async () => {
    passLoadLimits.workCenterDays = 3
    const a = dayRequests(2)
    const b = dayRequests(3)
    const c = dayRequests(1)
    const { events, letGo } = watchLoads(
      named([
        ['A', a],
        ['B', b],
        ['C', c],
      ]),
      new Set(['A1', 'B1']),
    )

    const loads = [getPasses(a, PARTS)]
    await vi.waitFor(() => expect(events).toEqual(['start A1']))
    loads.push(getPasses(b, PARTS))
    await settle()
    loads.push(getPasses(c, PARTS))
    await settle()

    // C alone would fit beside A (2 + 1 of 3), but B came first
    expect(events).toEqual(['start A1'])
    await letGo('A1')
    await vi.waitFor(() => expect(events).toEqual(['start A1', 'end A1', 'start B1']))
    await settle()
    expect(events).toEqual(['start A1', 'end A1', 'start B1'])
    await letGo('B1')
    await Promise.all(loads)

    expect(events).toEqual(['start A1', 'end A1', 'start B1', 'end B1', 'start C', 'end C'])
  })

  it('[HIGH] a load that fits beside a running one runs at once', async () => {
    passLoadLimits.workCenterDays = 3
    const a = dayRequests(2)
    const b = dayRequests(1)
    const { events, letGo } = watchLoads(
      named([
        ['A', a],
        ['B', b],
      ]),
      new Set(['A1']),
    )

    const first = getPasses(a, PARTS)
    await vi.waitFor(() => expect(events).toEqual(['start A1']))
    const answer = await getPasses(b, PARTS)

    expect(events).toEqual(['start A1', 'start B', 'end B'])
    expect([...answer.values()].every(o => o.ok)).toBe(true)
    await letGo('A1')
    await first
  })

  it('[HIGH] a failed load releases its weight: the load waiting behind it runs, and so does the next one', async () => {
    passLoadLimits.workCenterDays = 3
    const a = dayRequests(3)
    const b = dayRequests(3)
    const c = dayRequests(3)
    const { events, letGo } = watchLoads(
      named([
        ['A', a],
        ['B', b],
        ['C', c],
      ]),
      new Set(['A1']),
      new Set(['A1']),
    )

    const first = getPasses(a, PARTS)
    await vi.waitFor(() => expect(events).toEqual(['start A1']))
    const second = getPasses(b, PARTS)
    await settle()
    expect(events).toEqual(['start A1'])
    await letGo('A1')
    const [failed, waited] = await Promise.all([first, second])
    const after = await getPasses(c, PARTS)

    expect(events).toEqual(['start A1', 'end A1', 'start B', 'end B', 'start C', 'end C'])
    expect([...failed.values()].every(o => !o.ok && o.outage)).toBe(true)
    expect([...waited.values()].every(o => o.ok)).toBe(true)
    expect([...after.values()].every(o => o.ok)).toBe(true)
  })

  it('[HIGH] a load in chunks holds no weight between its chunks: a load that arrived during its first chunk runs before its second', async () => {
    passLoadLimits.workCenterDays = 3
    const a = dayRequests(6)
    const b = dayRequests(3)
    const { events, letGo } = watchLoads(
      named([
        ['A', a],
        ['B', b],
      ]),
      new Set(['A1']),
    )

    const first = getPasses(a, PARTS)
    await vi.waitFor(() => expect(events).toEqual(['start A1']))
    const second = getPasses(b, PARTS)
    await settle()
    await letGo('A1')
    await Promise.all([first, second])

    expect(events).toEqual(['start A1', 'end A1', 'start B', 'end B', 'start A', 'end A'])
  })

  describe("the current shift's lane (owner, 2026-11-30)", () => {
    const HOUR_MS = 3_600_000

    // Work centers in a 6-hour shift now, `into` hours in, with no job
    const shiftCenters = (n: number, into = 3) => {
      const now = Date.now()
      return Array.from({ length: n }, () => {
        const id = oid()
        floor.workCenters.set(id, {
          snapshot: countBased(id),
          jobs: [],
          shifts: {
            current: occurrence(
              new Date(now - into * HOUR_MS),
              new Date(now + (6 - into) * HOUR_MS),
            ),
            previous: null,
          },
        })
        return id
      })
    }

    // The current-shift passes of these work centers as the Live floor asks for them now, its
    // shifts read first: `full`, hourly, from the shift's start to now floored to 30 s, to its end
    const currentPasses = async (ids: string[]): Promise<PassRequest[]> => {
      const now = new Date()
      const shifts = await getShifts(ids, now)
      return ids.map(workCenterId => {
        const { from, to, end } = resolveRange(
          'currentShift',
          now,
          shifts[workCenterId] ?? null,
        ) as MonitoringRange
        return { workCenterId, from, to, end, step: 'hour', variant: 'full' }
      })
    }

    // GET /oee for the current shift, and the Live floor's oee section, as the system asks them
    const oeeNow = (workCenterId: string) =>
      calculate({ workCenterId, range: 'currentShift', userId: SYSTEM_IDENTITY })
    const system: AuthUser = { id: SYSTEM_IDENTITY, roles: [], permissions: ['*'] }
    const liveFloor = (ids: string[]) =>
      readWorkCenters({ user: system, workCenterIds: ids, include: ['oee'] })

    // Two requests that must compute the same `to` start at least 3 s before a 30 s boundary
    const sameWindow = async () => {
      const left = 30_000 - (Date.now() % 30_000)
      if (left < 3000) await new Promise(resolve => setTimeout(resolve, left + 100))
    }

    // Four work centers with a 6-hour shift now, 3 hours in, read as the Live floor reads them: the
    // plant's current-shift load at its shift's end weighs 4 × 0.25 = 1 work center-day, the reserve.
    // With a bound of 3, history may hold 2. Their current-shift passes weigh 0.125 each now.
    let reserveIds: string[] = []
    beforeEach(async () => {
      passLoadLimits.workCenterDays = 3
      reserveIds = shiftCenters(4)
      await getShifts(reserveIds, new Date())
    })

    const starts = (events: string[]) => events.filter(e => e.startsWith('start'))

    it('[HIGH] a history load started before any current shift is known cuts its later chunks to the reserve learned meanwhile: a current-shift load fits beside them', async () => {
      // As after a restart: no current shift read yet, so history may hold the whole bound
      forgetCurrentShifts()
      const h = dayRequests(6)
      const lane = reserveIds.slice(0, 2)
      const { events, letGo, weights } = watchLoads(
        namedIds([
          ['H', idsOf(h)],
          ['B', lane],
        ]),
        new Set(['H1', 'H2']),
      )

      const first = getPasses(h, PARTS)
      await vi.waitFor(() => expect(events).toEqual(['start H1']))
      // The Live floor reads its work centers' shifts: the reserve is now 1, history may hold 2
      await getShifts(reserveIds, new Date())
      await letGo('H1')
      await vi.waitFor(() => expect(events).toEqual(['start H1', 'end H1', 'start H2']))
      const answer = getPasses(await currentPasses(lane), PARTS)
      await vi.waitFor(() => expect(events).toContain('end B'))

      expect(events).toEqual(['start H1', 'end H1', 'start H2', 'start B', 'end B'])
      expect([...(await answer).values()].every(o => o.ok)).toBe(true)
      await letGo('H2')
      await first
      // The first chunk was cut before the reserve was known, the later ones after
      expect(weights.get('H')).toEqual([3, 2, 1])
    })

    it('[HIGH] a current-shift load arriving while history holds all it may hold runs at once', async () => {
      const a = dayRequests(2)
      const c = dayRequests(1)
      const lane = reserveIds.slice(0, 2)
      const { events, letGo } = watchLoads(
        namedIds([
          ['A', idsOf(a)],
          ['C', idsOf(c)],
          ['B', lane],
        ]),
        new Set(['A1']),
      )

      const first = getPasses(a, PARTS)
      await vi.waitFor(() => expect(events).toEqual(['start A1']))
      const history = getPasses(c, PARTS)
      await settle()
      // History holds its 2: C waits
      expect(events).toEqual(['start A1'])
      const answer = await getPasses(await currentPasses(lane), PARTS)

      expect(events).toEqual(['start A1', 'start B', 'end B'])
      expect([...answer.values()].every(o => o.ok)).toBe(true)
      await letGo('A1')
      await Promise.all([first, history])
      expect(events.slice(3)).toEqual(['end A1', 'start C', 'end C'])
    })

    it('[HIGH] a current-shift load arriving behind queued history loads runs before them', async () => {
      const a = dayRequests(2)
      const c = dayRequests(1)
      // Six more work centers, 3.6 hours into their shift: 0.9 together. Their shifts are read after
      // A's chunk was cut, as after a restart, so the lane has less room than the reserve says.
      const later = shiftCenters(6, 3.6)
      const { events, letGo } = watchLoads(
        namedIds([
          ['A', idsOf(a)],
          ['L', reserveIds],
          ['C', idsOf(c)],
          ['B', later],
        ]),
        new Set(['A1', 'L1']),
      )

      const loads = [getPasses(a, PARTS)]
      await vi.waitFor(() => expect(events).toEqual(['start A1']))
      loads.push(getPasses(await currentPasses(reserveIds), PARTS))
      await vi.waitFor(() => expect(events).toEqual(['start A1', 'start L1']))
      // History holds its 2: C waits. 2 + 0.5 + 0.9 is over the bound: B waits.
      loads.push(getPasses(c, PARTS))
      await settle()
      loads.push(getPasses(await currentPasses(later), PARTS))
      await settle()
      expect(events).toEqual(['start A1', 'start L1'])

      await letGo('A1')
      await vi.waitFor(() => expect(starts(events)).toHaveLength(4))
      await letGo('L1')
      await Promise.all(loads)

      expect(starts(events)).toEqual(['start A1', 'start L1', 'start B', 'start C'])
    })

    it('[HIGH] a GET /oee current-shift load arriving behind queued history loads runs before them', async () => {
      const a = dayRequests(2)
      const c = dayRequests(1)
      const [g] = reserveIds as [string]
      const { events, letGo } = watchLoads(
        namedIds([
          ['A', idsOf(a)],
          ['C', idsOf(c)],
          ['G', [g]],
        ]),
        new Set(['A1']),
      )

      const loads = [getPasses(a, PARTS)]
      await vi.waitFor(() => expect(events).toEqual(['start A1']))
      // History holds its 2: C waits
      loads.push(getPasses(c, PARTS))
      await settle()
      expect(events).toEqual(['start A1'])
      const oee = oeeNow(g)
      await vi.waitFor(() => expect(events).toEqual(['start A1', 'start G', 'end G']))

      const answer = await oee
      expect(answer.workCenterId).toBe(g)
      expect(answer.range?.from).toBe(floor.workCenters.get(g)?.shifts?.current?.startedAt)
      await letGo('A1')
      await Promise.all(loads)
      expect(events.slice(3)).toEqual(['end A1', 'start C', 'end C'])
    })

    it('[HIGH] a Live floor request sharing the pass of a GET /oee current-shift load never waits behind history', async () => {
      await sameWindow()
      const a = dayRequests(2)
      const c = dayRequests(1)
      const [g] = reserveIds as [string]
      const { events, letGo } = watchLoads(
        namedIds([
          ['A', idsOf(a)],
          ['C', idsOf(c)],
          ['G', [g]],
        ]),
        new Set(['A1', 'G1']),
      )

      const loads = [getPasses(a, PARTS)]
      await vi.waitFor(() => expect(events).toEqual(['start A1']))
      // History holds its 2: C waits
      loads.push(getPasses(c, PARTS))
      await settle()
      // GET /oee starts the work center's current-shift pass; the Live floor then asks for that key
      const oee = oeeNow(g)
      await vi.waitFor(() => expect(events).toEqual(['start A1', 'start G1']))
      const live = liveFloor([g])
      await settle()
      await letGo('G1')
      const [answer, floorAnswer] = await Promise.all([oee, live])

      // Both from the one load, while history still holds its room and C waits
      expect(starts(events)).toEqual(['start A1', 'start G1'])
      expect(answer.workCenterId).toBe(g)
      expect(floorAnswer.data).toHaveLength(1)
      expect(floorAnswer.data[0]?.errors).toEqual([])
      expect(floorAnswer.data[0]).toHaveProperty('oee')
      await letGo('A1')
      await Promise.all(loads)
      expect(starts(events)).toEqual(['start A1', 'start G1', 'start C'])
    })

    it('[HIGH] a GET /oee from/to reaching back before the current shift loads as history, whole: it waits behind queued history, and the Live floor after it does not wait for it', async () => {
      const a = dayRequests(2)
      const c = dayRequests(1)
      const [f] = reserveIds as [string]
      const { events, letGo, weights } = watchLoads(
        namedIds([
          ['A', idsOf(a)],
          ['C', idsOf(c)],
          ['F', [f]],
        ]),
        new Set(['A1']),
      )
      const shiftStart = Date.parse(floor.workCenters.get(f)?.shifts?.current?.startedAt as string)

      const loads = [getPasses(a, PARTS)]
      await vi.waitFor(() => expect(events).toEqual(['start A1']))
      // History holds its 2: C waits
      loads.push(getPasses(c, PARTS))
      await settle()
      // The current shift so far and the 8 hours before it: 11 hours, 0.46 work center-day
      const back = calculate({
        workCenterId: f,
        from: new Date(shiftStart - 8 * HOUR_MS),
        to: new Date(),
        userId: SYSTEM_IDENTITY,
      })
      await settle()
      expect(events).toEqual(['start A1'])
      // The same work center's current shift is a key of its own, in the lane
      const live = await liveFloor([f])

      expect(live.data[0]?.errors).toEqual([])
      expect(starts(events)).toEqual(['start A1', 'start F'])
      expect(weights.get('F')?.[0]).toBeLessThan(0.13)
      await letGo('A1')
      await Promise.all([back, ...loads])
      // C, then the request reaching back, in the order they came
      expect(starts(events)).toEqual(['start A1', 'start F', 'start C', 'start F'])
      expect(weights.get('F')?.[1]).toBeGreaterThan(0.45)
    })

    it('[HIGH] history together never holds more than the bound less the reserve, and all loads never more than the bound', async () => {
      const h1 = dayRequests(5)
      const h2 = dayRequests(2)
      const l = await currentPasses(reserveIds)
      const lane = new Set(reserveIds)
      const load = oeeLoad.loadContexts
      const holding = { history: 0, total: 0 }
      const most = { history: 0, total: 0 }
      const sizes: number[] = []
      vi.spyOn(oeeLoad, 'loadContexts').mockImplementation(async (chunk, options) => {
        const weight = chunk.reduce((sum, r) => sum + oeeLoad.workCenterDaysOf(r), 0)
        const history = !lane.has(chunk[0]?.workCenterId as string)
        if (history) sizes.push(weight)
        holding.total += weight
        if (history) holding.history += weight
        most.total = Math.max(most.total, holding.total)
        most.history = Math.max(most.history, holding.history)
        try {
          // Long enough for every load that could run beside this one to start
          await new Promise(resolve => setTimeout(resolve, 50))
          return await load(chunk, options)
        } finally {
          holding.total -= weight
          if (history) holding.history -= weight
        }
      })

      await Promise.all([getPasses(h1, PARTS), getPasses(h2, PARTS), getPasses(l, PARTS)])

      // h1 in chunks of at most 2, h2 in one
      expect([...sizes].sort()).toEqual([1, 2, 2, 2])
      expect(most.history).toBeLessThanOrEqual(2)
      expect(most.total).toBeLessThanOrEqual(3)
    })

    it('[HIGH] with GET /oee loads among them, history never holds more than the bound less the reserve, all loads never more than the bound, and the current-shift loads start in the order they came', async () => {
      const a = dayRequests(2)
      const c = dayRequests(1)
      const [g, f, ...rest] = reserveIds as [string, string, ...string[]]
      const { events, letGo, most } = watchLoads(
        namedIds([
          ['A', idsOf(a)],
          ['C', idsOf(c)],
          ['F', [f]],
          ['G', [g]],
          ['L', rest],
        ]),
        new Set(['A1']),
        new Set(),
        new Set([g, ...rest]),
      )
      const shiftStart = Date.parse(floor.workCenters.get(f)?.shifts?.current?.startedAt as string)

      const loads: Array<Promise<unknown>> = [getPasses(a, PARTS)]
      await vi.waitFor(() => expect(events).toEqual(['start A1']))
      loads.push(getPasses(c, PARTS))
      await settle()
      // A GET /oee reaching back before the current shift: history
      loads.push(
        calculate({
          workCenterId: f,
          from: new Date(shiftStart - 8 * HOUR_MS),
          to: new Date(),
          userId: SYSTEM_IDENTITY,
        }),
      )
      await settle()
      // GET /oee for the current shift, then the Live floor for two other work centers
      loads.push(oeeNow(g))
      await settle()
      loads.push(liveFloor(rest))
      await settle()
      await letGo('A1')
      await Promise.all(loads)

      const order = (names: string[]) =>
        starts(events).filter(e => names.some(name => e.startsWith(`start ${name}`)))
      expect(order(['G', 'L'])).toEqual(['start G', 'start L'])
      expect(order(['A', 'C', 'F'])).toEqual(['start A1', 'start C', 'start F'])
      expect(most.history).toBeLessThanOrEqual(2)
      expect(most.total).toBeLessThanOrEqual(3)
    })

    it('[HIGH] a failed current-shift load releases its weight: the current-shift load waiting behind it runs, before the history load that waited longer', async () => {
      const a = dayRequests(2)
      const c = dayRequests(1)
      // Six more work centers, 3.6 hours into their shift: 0.9 together, read after A's chunk was cut
      const later = shiftCenters(6, 3.6)
      const { events, letGo } = watchLoads(
        namedIds([
          ['A', idsOf(a)],
          ['L', reserveIds],
          ['C', idsOf(c)],
          ['B', later],
        ]),
        new Set(['A1', 'L1']),
        new Set(['L1']),
      )

      const loads = [getPasses(a, PARTS)]
      await vi.waitFor(() => expect(events).toEqual(['start A1']))
      const failing = getPasses(await currentPasses(reserveIds), PARTS)
      await vi.waitFor(() => expect(events).toEqual(['start A1', 'start L1']))
      // History holds its 2: C waits. 2 + 0.5 + 0.9 is over the bound: B waits.
      loads.push(getPasses(c, PARTS))
      await settle()
      loads.push(getPasses(await currentPasses(later), PARTS))
      await settle()
      expect(events).toEqual(['start A1', 'start L1'])

      await letGo('L1')
      const failed = await failing
      await vi.waitFor(() => expect(events).toContain('end B'))
      // B took the room L1 left; C still waits for history's room
      expect(starts(events)).toEqual(['start A1', 'start L1', 'start B'])
      expect([...failed.values()].every(o => !o.ok && o.outage)).toBe(true)

      await letGo('A1')
      await Promise.all(loads)
      expect(starts(events)).toEqual(['start A1', 'start L1', 'start B', 'start C'])
    })

    it('[HIGH] a failed GET /oee current-shift load releases its weight: the current-shift load waiting behind it runs, before the history load that waited longer', async () => {
      // As after a restart: A's chunk is cut before any current shift is read, so history may hold
      // the whole bound. 4 work centers × 0.7 day: 2.8 of 3.
      forgetCurrentShifts()
      const a = seed(4).map(id =>
        closedRequest(id, { from: at('00:00'), to: at('16:48'), end: at('16:48') }),
      )
      const c = dayRequests(1)
      const [g, b] = reserveIds as [string, string]
      const { events, letGo } = watchLoads(
        namedIds([
          ['A', idsOf(a)],
          ['G', [g]],
          ['C', idsOf(c)],
          ['B', [b]],
        ]),
        new Set(['A1', 'G1']),
        new Set(['G1']),
      )

      const loads = [getPasses(a, PARTS)]
      await vi.waitFor(() => expect(events).toEqual(['start A1']))
      // GET /oee reads its shift (the reserve is 0.25) and fits in the lane: 2.8 + 0.125
      const failing = oeeNow(g)
      await vi.waitFor(() => expect(events).toEqual(['start A1', 'start G1']))
      // History may now hold 2.75 and holds 2.8: C waits. 2.925 + 0.125 is over the bound: B waits.
      loads.push(getPasses(c, PARTS))
      await settle()
      loads.push(getPasses(await currentPasses([b]), PARTS))
      await settle()
      expect(events).toEqual(['start A1', 'start G1'])

      await letGo('G1')
      await expect(failing).rejects.toBeInstanceOf(CustomError)
      await vi.waitFor(() => expect(events).toContain('end B'))
      // B took the room G1 left; C still waits for history's room
      expect(starts(events)).toEqual(['start A1', 'start G1', 'start B'])

      await letGo('A1')
      await Promise.all(loads)
      expect(starts(events)).toEqual(['start A1', 'start G1', 'start B', 'start C'])
    })
  })
})

describe('kept passes', () => {
  const keepUntil = new Date(Date.now() + 3_600_000)

  beforeEach(async () => {
    await dropAllKept('test')
  })

  it('a kept closed pass is read from MongoDB and not computed again once Redis forgot it', async () => {
    const [id] = seed(1)
    const first = await getPasses([closedRequest(id as string, { keepUntil })], PARTS)
    await redisClient.flushall()
    const loads = vi.spyOn(oeeLoad, 'loadContexts')

    const request = closedRequest(id as string, { keepUntil })
    const second = await getPasses([request], PARTS)

    expect(loads).not.toHaveBeenCalled()
    expect(second.get(request)).toEqual([...first.values()][0])
    expect(await raw.keys('performance:pass:*')).toEqual([])
    const stored = await KeptPass.find({}).lean()
    expect(stored.map(s => s.expiresAt)).toEqual([keepUntil])
    expect(stored[0]?.tagIds).toEqual([counterOf(id as string)])
  })

  it('keeps a pass until the latest keepUntil its requests ask', async () => {
    const [id] = seed(1)
    const later = new Date(keepUntil.getTime() + 60_000)
    await getPasses(
      [
        closedRequest(id as string, { keepUntil }),
        closedRequest(id as string, { keepUntil: later }),
      ],
      PARTS,
    )
    expect((await KeptPass.find({}).lean()).map(s => s.expiresAt)).toEqual([later])
  })

  it('keeps no pass without keepUntil, nor a live one: those stay in Redis as before', async () => {
    const [id] = seed(1)
    await getPasses([closedRequest(id as string), shiftRequest(id as string, { keepUntil })], PARTS)
    expect(await KeptPass.countDocuments()).toBe(0)
    expect(await raw.keys('performance:pass:*')).toHaveLength(8)
  })
})

describe('the weight of kept pieces', () => {
  const dayPiece = (d: number, keepUntil?: Date): PassRequest => ({
    workCenterId: 'a'.repeat(24),
    from: new Date(Date.UTC(2026, 0, d)),
    to: new Date(Date.UTC(2026, 0, d + 1)),
    end: new Date(Date.UTC(2026, 0, d + 1)),
    step: 'day',
    variant: 'production',
    ...(keepUntil ? { keepUntil } : {}),
  })
  const keepUntil = new Date(Date.now() + 24 * 60 * 60_000)

  it('[HIGH] a kept piece weighs its period and its own share; any other pass only its period', () => {
    expect(oeeLoad.workCenterDaysOf(dayPiece(1))).toBe(1)
    expect(oeeLoad.workCenterDaysOf(dayPiece(1, keepUntil))).toBe(
      1 + oeeLoad.passLoadWeights.keptPiece,
    )
    expect(oeeLoad.passLoadWeights.keptPiece).toBeGreaterThan(0)
  })

  it('[HIGH] a batch of kept day pieces holds as many as fit the bound with their shares', () => {
    const limits = { ...passLoadLimits }
    try {
      // Half a day of room, so the sum's rounding never decides the cut
      passLoadLimits.workCenterDays = 13.5
      const pieces = Array.from({ length: 20 }, (_, i) => dayPiece(i + 1, keepUntil))
      const perBatch = Math.floor(13.5 / (1 + oeeLoad.passLoadWeights.keptPiece))
      expect(passBatches(pieces).map(b => b.length)).toEqual([perBatch, 20 - perBatch])
      expect(perBatch).toBeLessThan(13)
    } finally {
      Object.assign(passLoadLimits, limits)
    }
  })
})
