import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The passes are cached on a real Redis, started before performance builds its clients. The plant
// is in Berlin, whose clocks go back on 2026-10-25; every other day here is a plain one.
const { redis } = await vi.hoisted(async () => {
  const { startRedisTestContainer } = await import('@mes/testing')
  const redis = await startRedisTestContainer()
  process.env.REDIS_URL = redis.url
  process.env.PLANT_TIMEZONE = 'Europe/Berlin'
  return { redis }
})

import express from 'express'
import { Types } from 'mongoose'
import request from 'supertest'
import { SYSTEM_IDENTITY } from '../../constants/identity.js'
import { errorHandler } from '../../core/middleware/error-handler.js'
import { closeRedis, initRedis, redisClient } from '../../lib/redis.js'
import { withRequestMetrics } from '../../lib/request-metrics.js'
import { bootstrapSystemReasons } from '../reason/reason.bootstrap.js'
import { UnplannedStop } from '../unplanned-stop/unplanned-stop.model.js'
import {
  countBased,
  counterOf,
  type Floor,
  occurrence,
  oid,
  rawJob,
  stubFloor,
} from './_test-floor.js'
import * as oeeLoad from './oee.load.js'
import oeeRoutes from './oee.routes.js'
import { getSeries, type SeriesBucket } from './oee.series.js'
import { calculate } from './oee.service.js'
import { oeeSeriesQuerySchema } from './oee.validators.js'
import * as passCache from './pass.cache.js'

// A plant-local time on 2026-11-23 (Berlin, UTC+1), or on the given day
const local = (hhmm: string, day = '2026-11-23', offset = '+01:00') =>
  new Date(`${day}T${hhmm}:00.000${offset}`)
const iso = (d: Date) => d.toISOString()
const now = (at: Date) => vi.setSystemTime(at)
const system = { userId: SYSTEM_IDENTITY }

let floor: Floor

// A count-based work center on its shift, with a job order running since the shift started
function onShift(start: Date, end: Date, name = 'Morning'): string {
  const id = oid()
  floor.workCenters.set(id, {
    snapshot: countBased(id),
    jobs: [rawJob(id, start, null)],
    shifts: { current: occurrence(start, end, name), previous: null },
  })
  return id
}

const span = (b: { from: string; to: string }) => [b.from, b.to]

beforeAll(async () => {
  await initRedis()
})

afterAll(async () => {
  await closeRedis()
  await redis.stop()
})

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  floor = stubFloor()
  await redisClient.flushall()
  await bootstrapSystemReasons()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('getSeries', () => {
  it('an 8-hour shift 06:00–14:00 asked in its last hour → 8 hourly buckets, the last partial, and a total', async () => {
    const wc = onShift(local('06:00'), local('14:00'))
    now(local('13:42'))

    const series = await getSeries({ workCenterId: wc, range: 'currentShift', ...system })

    expect(series.workCenterId).toBe(wc)
    expect(series.step).toBe('hour')
    expect(series.buckets).toHaveLength(8)
    expect(span(series.buckets[0] as SeriesBucket)).toEqual([
      iso(local('06:00')),
      iso(local('07:00')),
    ])
    expect(span(series.buckets[7] as SeriesBucket)).toEqual([
      iso(local('13:00')),
      iso(local('13:42')),
    ])
    expect(series.total).toMatchObject({
      workCenterId: wc,
      range: { from: iso(local('06:00')), to: iso(local('13:42')) },
      oee: { status: 'ok' },
    })
  })

  it.each([
    ['currentShift', 'currentShift'],
    ['today', 'history'],
    ['yesterday', 'history'],
  ] as const)('[HIGH] range=%s loads its passes in the %s lane, as the Live floor would (owner, 2026-11-30)', async (range, load) => {
    const wc = onShift(local('06:00'), local('14:00'))
    now(local('10:42'))
    const passes = vi.spyOn(passCache, 'getPasses')

    await getSeries({ workCenterId: wc, range, ...system })

    expect(passes).toHaveBeenCalledOnce()
    expect(passes.mock.calls[0]?.[0].map(r => passCache.passLoadOf(r))).toEqual([load])
  })

  it.each([
    ['currentShift', 'currentShift'],
    ['today', 'history'],
    ['yesterday', 'history'],
  ] as const)('[HIGH] GET /oee range=%s loads its passes in the %s lane, as the Live floor would (owner, 2026-11-30)', async (range, load) => {
    const wc = onShift(local('06:00'), local('14:00'))
    now(local('10:42'))
    const passes = vi.spyOn(passCache, 'getPasses')

    await calculate({ workCenterId: wc, range, ...system })

    expect(passes).toHaveBeenCalledOnce()
    expect(passes.mock.calls[0]?.[0].map(r => passCache.passLoadOf(r))).toEqual([load])
  })

  it('[HIGH] GET /oee over a from/to reaching back before the current shift into it loads as history, whole', async () => {
    const wc = onShift(local('06:00'), local('14:00'))
    now(local('10:42'))
    // The Live floor has read the work center's current shift
    await getSeries({ workCenterId: wc, range: 'currentShift', ...system })
    const passes = vi.spyOn(passCache, 'getPasses')

    await calculate({
      workCenterId: wc,
      from: local('22:00', '2026-11-22'),
      to: local('10:42'),
      ...system,
    })

    expect(passes.mock.calls[0]?.[0].map(r => passCache.passLoadOf(r))).toEqual(['history'])
  })

  it('the same shift asked at 10:42 → 5 buckets, the last 10:00–10:42', async () => {
    const wc = onShift(local('06:00'), local('14:00'))
    now(local('10:42'))

    const series = await getSeries({ workCenterId: wc, range: 'currentShift', ...system })

    expect(series.buckets).toHaveLength(5)
    expect(span(series.buckets[4] as SeriesBucket)).toEqual([
      iso(local('10:00')),
      iso(local('10:42')),
    ])
  })

  it('yesterday → 24 buckets', async () => {
    const wc = onShift(local('06:00'), local('14:00'))
    now(local('10:42'))

    const series = await getSeries({ workCenterId: wc, range: 'yesterday', ...system })

    expect(series.buckets).toHaveLength(24)
    expect(series.buckets[0]?.from).toBe(iso(local('00:00', '2026-11-22')))
    expect(series.buckets[23]?.to).toBe(iso(local('00:00')))
  })

  it('yesterday on the day the plant clocks go back (2026-10-25) → 25 buckets', async () => {
    const wc = onShift(local('06:00', '2026-10-26'), local('14:00', '2026-10-26'))
    now(local('10:00', '2026-10-26'))

    const series = await getSeries({ workCenterId: wc, range: 'yesterday', ...system })

    expect(series.buckets).toHaveLength(25)
    expect(series.buckets[0]?.from).toBe(iso(local('00:00', '2026-10-25', '+02:00')))
    expect(series.buckets[24]?.to).toBe(iso(local('00:00', '2026-10-26')))
  })

  it('each bucket equals GET /oee over the same hour, and the total equals GET /oee for the range', async () => {
    const wc = onShift(local('06:00'), local('14:00'))
    // A 12-minute breakdown in the 08:00 hour, so the hours differ
    await UnplannedStop.create({
      workCenterId: new Types.ObjectId(wc),
      reasonId: null,
      source: 'manual',
      startAt: local('08:20'),
      endAt: local('08:32'),
      createdBy: null,
    })
    floor.countsPerMinute.set(counterOf(wc), 27)
    now(local('13:42'))

    const series = await getSeries({ workCenterId: wc, range: 'currentShift', ...system })

    expect(series.buckets[2]?.availability.ratio).toBeCloseTo(48 / 60)
    for (const bucket of series.buckets) {
      const { from, to, ...answer } = bucket
      const hour = await calculate({
        workCenterId: wc,
        from: new Date(from),
        to: new Date(to),
        ...system,
      })
      expect(answer).toEqual(hour)
      expect(answer.range).toEqual({ from, to })
    }
    expect(series.total).toEqual(
      await calculate({ workCenterId: wc, range: 'currentShift', ...system }),
    )
  })

  it('GET /oee?range=today, then the series for today within 30 s → the second computes no pass', async () => {
    const wc = onShift(local('06:00'), local('14:00'))
    now(local('10:42'))

    const oee = await withRequestMetrics(() =>
      calculate({ workCenterId: wc, range: 'today', ...system }),
    )
    now(new Date(local('10:42').getTime() + 20_000))
    const series = await withRequestMetrics(() =>
      getSeries({ workCenterId: wc, range: 'today', ...system }),
    )

    expect(oee.metrics.passes).toBe(1)
    expect(series.metrics.passes).toBe(0)
    expect(series.result.total).toEqual(oee.result)
    expect(series.result.buckets).toHaveLength(11)
  })

  it('[HIGH] a virtual work center of three contributors on different shifts composes the buckets that start in the same hour, loading each contributor once', async () => {
    const morning = onShift(local('06:00'), local('14:00'), 'Morning')
    const day = onShift(local('07:00'), local('19:00'), 'Day')
    const early = onShift(local('06:30'), local('14:30'), 'Early')
    floor.countsPerMinute.set(counterOf(day), 15)
    floor.countsPerMinute.set(counterOf(early), 24)
    const line = oid()
    const average = {
      rule: 'average',
      contributors: [morning, day, early].map(workCenterId => ({ workCenterId, weight: null })),
    }
    floor.workCenters.set(line, {
      snapshot: {
        _id: line,
        type: 'virtual',
        status: 'active',
        metricComposition: { availability: average, productivity: average, quality: average },
      },
      jobs: [],
    })
    now(local('10:42'))
    const loads = vi.spyOn(oeeLoad, 'loadContexts')

    const { result: series, metrics } = await withRequestMetrics(() =>
      getSeries({ workCenterId: line, range: 'currentShift', ...system }),
    )

    expect(loads).toHaveBeenCalledOnce()
    expect(loads.mock.calls[0]?.[0].map(r => [r.workCenterId, iso(r.from)])).toEqual(
      expect.arrayContaining([
        [morning, iso(local('06:00'))],
        [day, iso(local('07:00'))],
        [early, iso(local('06:30'))],
      ]),
    )
    expect(metrics.passes).toBe(3)
    expect(series.total.range).toEqual({ from: iso(local('06:00')), to: iso(local('10:42')) })
    expect(series.buckets.map(span)).toEqual([
      [iso(local('06:00')), iso(local('07:00'))],
      [iso(local('07:00')), iso(local('08:00'))],
      [iso(local('08:00')), iso(local('09:00'))],
      [iso(local('09:00')), iso(local('10:00'))],
      [iso(local('10:00')), iso(local('10:42'))],
    ])

    // Each contributor's own buckets, from the passes just computed
    const own = await Promise.all(
      [morning, day, early].map(id =>
        getSeries({ workCenterId: id, range: 'currentShift', ...system }),
      ),
    )
    const hourOf = (from: string) => {
      const start = new Date(from)
      start.setUTCMinutes(0, 0, 0)
      return start.getTime()
    }
    for (const bucket of series.buckets) {
      const inHour = own.flatMap(s => s.buckets.filter(b => hourOf(b.from) === hourOf(bucket.from)))
      const mean = (pick: (b: SeriesBucket) => number) =>
        inHour.reduce((sum, b) => sum + pick(b), 0) / inHour.length
      expect(bucket.productivity.ratio).toBeCloseTo(mean(b => b.productivity.ratio))
      expect(bucket.availability.ratio).toBeCloseTo(mean(b => b.availability.ratio))
      expect(bucket.quality.ratio).toBeCloseTo(mean(b => b.quality.ratio))
      expect(bucket).toMatchObject({
        workCenterId: line,
        range: { from: bucket.from, to: bucket.to },
        availability: { figures: null },
        productivity: { figures: null },
        quality: { figures: null },
      })
    }
    // The Day shift has no bucket at 06:00: it counts as no_context there, so that bucket averages
    // the Morning (30 a minute, 100%) and Early (24 a minute, 80%) contributors alone
    expect(series.buckets[0]?.productivity.ratio).toBeCloseTo((1 + 0.8) / 2)
    expect(series.buckets[1]?.productivity.ratio).toBeCloseTo((1 + 0.5 + 0.8) / 3)
  })
})

describe('getSeries for a virtual work center without a physical contributor', () => {
  // Each bucket is composed as the total is: no composition is not calculable, as GET /oee
  // always answered it, and empty contributor lists have no context
  it.each([
    ['without a composition', undefined, 'not_calculable'],
    [
      'with empty contributor lists',
      {
        availability: { rule: 'average', contributors: [] },
        productivity: { rule: 'average', contributors: [] },
        quality: { rule: 'average', contributors: [] },
      },
      'no_context',
    ],
  ])('%s: today has the hours of the plant day so far and the range asked', async (_name, metricComposition, status) => {
    const line = oid()
    floor.workCenters.set(line, {
      snapshot: { _id: line, type: 'virtual', status: 'active', metricComposition },
      jobs: [],
    })
    now(local('10:42'))

    const series = await getSeries({ workCenterId: line, range: 'today', ...system })

    const today = { from: iso(local('00:00')), to: iso(local('10:42')) }
    expect(series.total).toMatchObject({ range: today, oee: { status } })
    expect(series.buckets).toHaveLength(11)
    expect(span(series.buckets[0] as SeriesBucket)).toEqual([
      iso(local('00:00')),
      iso(local('01:00')),
    ])
    expect(span(series.buckets[10] as SeriesBucket)).toEqual([iso(local('10:00')), today.to])
    for (const bucket of series.buckets) {
      expect(bucket).toMatchObject({
        workCenterId: line,
        range: { from: bucket.from, to: bucket.to },
        availability: { status },
        productivity: { status },
        quality: { status },
        oee: { status },
      })
    }
  })
})

describe('GET /oee/series', () => {
  const permitted = { permissions: ['readOee'] }

  function appFor(user: { permissions: string[]; workCenterIds?: string[] }) {
    const app = express()
    app.use((req, _res, next) => {
      req.user = { id: new Types.ObjectId().toHexString(), roles: [], workCenterIds: [], ...user }
      next()
    })
    app.use(oeeRoutes)
    app.use(errorHandler)
    return app
  }

  it('answers { data: { workCenterId, step, total, buckets } } with unrounded ratios and figures', async () => {
    const wc = onShift(local('06:00'), local('14:00'))
    now(local('10:42'))

    const res = await request(appFor({ ...permitted, workCenterIds: [wc] })).get(
      `/oee/series?workCenterId=${wc}&range=currentShift`,
    )

    expect(res.status).toBe(200)
    expect(Object.keys(res.body.data).sort()).toEqual(['buckets', 'step', 'total', 'workCenterId'])
    const figures = {
      availability: {
        ratio: 1,
        figures: {
          plannedMs: expect.any(Number),
          runMs: expect.any(Number),
          downtimeMs: 0,
          excludedStopMs: 0,
        },
      },
      productivity: {
        ratio: 1,
        figures: {
          actualOutput: expect.any(Number),
          idealOutput: expect.any(Number),
          jobs: [expect.objectContaining({ ratio: 1 })],
        },
      },
      quality: {
        ratio: 1,
        figures: {
          total: expect.any(Number),
          good: expect.any(Number),
          oeeScrap: 0,
          excludedScrap: 0,
        },
      },
    }
    expect(res.body.data.total).toMatchObject(figures)
    expect(res.body.data.buckets).toHaveLength(5)
    expect(res.body.data.buckets[0]).toMatchObject({
      ...figures,
      from: iso(local('06:00')),
      to: iso(local('07:00')),
    })
  })

  it('[CRITICAL] refuses a work center outside the caller work centers as GET /oee does, with no OEE data', async () => {
    const wc = onShift(local('06:00'), local('14:00'))
    now(local('10:42'))

    const res = await request(appFor({ ...permitted, workCenterIds: [oid()] })).get(
      `/oee/series?workCenterId=${wc}&range=today`,
    )
    const oee = await request(appFor({ ...permitted, workCenterIds: [oid()] })).get(
      `/oee?workCenterId=${wc}&range=today`,
    )

    expect(res.status).toBe(404)
    expect(res.body.error.code).toBe(oee.body.error.code)
    expect(res.body.data).toBeUndefined()
  })

  it('[CRITICAL] needs readOee; without it → 403 auth.insufficient_permissions', async () => {
    const wc = onShift(local('06:00'), local('14:00'))

    const res = await request(appFor({ permissions: ['readJobOrders'], workCenterIds: [wc] })).get(
      `/oee/series?workCenterId=${wc}&range=today`,
    )

    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('auth.insufficient_permissions')
  })

  it.each([
    ['range=previousShift', 'previousShift'],
    ['range=last7Days', 'last7Days'],
    ['a missing range', undefined],
  ])('rejects %s → 400', async (_name, range) => {
    const wc = oid()
    expect(oeeSeriesQuerySchema.safeParse({ workCenterId: wc, range }).success).toBe(false)

    const res = await request(appFor({ ...permitted, workCenterIds: [wc] })).get(
      `/oee/series?workCenterId=${wc}${range ? `&range=${range}` : ''}`,
    )

    expect(res.status).toBe(400)
  })

  it('rejects a missing workCenterId → 400', async () => {
    expect(oeeSeriesQuerySchema.safeParse({ range: 'today' }).success).toBe(false)

    const res = await request(appFor(permitted)).get('/oee/series?range=today')

    expect(res.status).toBe(400)
  })
})
