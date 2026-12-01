import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PRIVILEGES } from '@mes/privileges'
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

// The passes, snapshots and shifts are cached on a real Redis, started before performance builds
// its clients
const { redis } = await vi.hoisted(async () => {
  const { startRedisTestContainer } = await import('@mes/testing')
  const redis = await startRedisTestContainer()
  process.env.REDIS_URL = redis.url
  return { redis }
})

import type { RequestHandler } from 'express'
import { SYSTEM_IDENTITY } from '../../constants/identity.js'
import { initI18n } from '../../core/loaders/i18n.js'
import * as productionClient from '../../lib/internal-api/production.client.js'
import { forgetCurrentShifts } from '../../lib/internal-api/shift.client.js'
import { logger } from '../../lib/logger.js'
import { closeRedis, initRedis, redisClient } from '../../lib/redis.js'
import { counterOf, type Floor, occurrence } from '../oee/_test-floor.js'
import * as passCache from '../oee/pass.cache.js'
import { PerformanceRuntimePolicy } from '../policy/policy.model.js'
import { bootstrapSystemReasons } from '../reason/reason.bootstrap.js'
import {
  appFor,
  type Caller,
  caller,
  callsTo,
  DAY,
  getFrom,
  iso,
  job,
  local,
  logged,
  MORNING,
  NIGHT,
  now,
  plannedStop,
  reason,
  scrap,
  startFloor,
  unplannedStop,
  virtualWorkCenter,
  workCenter,
} from './_test-plant.js'
import plantRoutes from './plant.routes.js'
import * as stopsRepository from './stops.repository.js'
import workCenterRoutes from './work-centers.routes.js'

type Ratios = {
  status: string
  oee: number | null
  availability: number
  productivity: number | null
  quality: number | null
}
type PlantAnswer = {
  oee: {
    current: Ratios & { asOf: string }
    previous: Ratios | null
    workCenterCount: number
  } | null
  states: Record<string, number> | null
  shifts: Array<Record<string, unknown>> | null
  errors: Array<{ part: string; code: string; workCenterIds?: string[]; message: string }>
}

let floor: Floor
let i18n: RequestHandler

const app = (user: Caller) => appFor(user, i18n, [plantRoutes, workCenterRoutes])

const get = (user: Caller = caller()) => getFrom(app(user), '/monitoring/plant')

const plant = async (user?: Caller): Promise<PlantAnswer> => {
  const res = await get(user)
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body.data as PlantAnswer
}

const currentOf = async (user?: Caller) => (await plant(user)).oee?.current as Ratios

const LOCALES = resolve(fileURLToPath(import.meta.url), '../../../../locales')
const translation = (lng: string) =>
  JSON.parse(readFileSync(resolve(LOCALES, lng, 'translation.json'), 'utf8')) as Record<
    string,
    Record<string, string> | undefined
  >

// A 06:00–18:00 shift, asked at 15:00: job orders from 06:00 to 14:00 lie whole inside it
const LONG_DAY = occurrence(local('06:00'), local('18:00'), 'Day')

// A: 480 planned minutes, a 60-minute breakdown, 27 a minute against 30 (0.90), 2% scrap (0.98)
const workCenterA = () => {
  const wc = workCenter({ current: LONG_DAY, counts: 27 })
  const jo = job(wc, local('06:00'), local('14:00'))
  // The counter counts 27 × 480 = 12,960 over the job; 259.2 of them scrapped leaves 0.98
  scrap(jo, 259.2, local('07:00'), local('08:00'))
  return { wc, jo }
}

// B: 480 planned minutes, a 4-hour breakdown, 28.5 a minute (0.95), 1% scrap (0.99)
const workCenterB = () => {
  const wc = workCenter({ current: LONG_DAY, counts: 28.5 })
  const jo = job(wc, local('06:00'), local('14:00'))
  scrap(jo, 136.8, local('07:00'), local('08:00'))
  return { wc, jo }
}

beforeAll(async () => {
  await initRedis()
  i18n = await initI18n()
})

afterAll(async () => {
  await closeRedis()
  await redis.stop()
})

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  floor = startFloor()
  await redisClient.flushall()
  await bootstrapSystemReasons()
  now(local('10:42:11'))
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  // The current shifts the service read in this test do not carry into the next one's reserve
  forgetCurrentShifts()
})

// ── Plant OEE ───────────────────────────────────────────────────────────────

describe('GET /monitoring/plant: OEE composed in time', () => {
  it('A (480 planned, 420 run, ratio 0.90, quality 0.98), B (480 planned, 240 run, ratio 0.95, quality 0.99), C (no job order) → availability 0.6875, productivity 0.9182, quality 0.9838, OEE 0.6210; workCenterCount 2', async () => {
    now(local('15:00:10'))
    const { wc: a } = workCenterA()
    await unplannedStop(a, local('09:00'), local('10:00'))
    const { wc: b } = workCenterB()
    await unplannedStop(b, local('10:00'), local('14:00'))
    workCenter({ current: LONG_DAY })

    const { oee } = await plant()

    // availability = Σ run ÷ Σ planned = (420 + 240) ÷ (480 + 480) = 660 ÷ 960
    expect(oee?.current.availability).toBeCloseTo(0.6875, 10)
    // productivity = Σ (ratio × run) ÷ Σ run = (0.90 × 420 + 0.95 × 240) ÷ 660 = 606 ÷ 660
    expect(oee?.current.productivity).toBeCloseTo(606 / 660, 10)
    expect(oee?.current.productivity).toBeCloseTo(0.9182, 4)
    // Ruling 2: net run is Σ (capped ratio × run), the weight productivity's numerator holds:
    // A 0.90 × 420 = 378, B 0.95 × 240 = 228. quality = (0.98 × 378 + 0.99 × 228) ÷ (378 + 228)
    // = (370.44 + 225.72) ÷ 606 = 596.16 ÷ 606
    expect(oee?.current.quality).toBeCloseTo(596.16 / 606, 10)
    expect(oee?.current.quality).toBeCloseTo(0.9838, 4)
    // OEE = A × P × Q = 660/960 × 606/660 × 596.16/606 = 596.16 ÷ 960, good output time ÷ planned
    expect(oee?.current.oee).toBeCloseTo(596.16 / 960, 10)
    expect(oee?.current.oee).toBeCloseTo(0.621, 4)
    expect(oee?.current.status).toBe('ok')
    expect(oee?.workCenterCount).toBe(2)
  })

  it('A with two job orders (ratio 0.80 on 200 min, 1.00 on 220 min) beside B → the run-time-weighted productivity of all three: (0.80 × 200 + 1.00 × 220 + 0.95 × 240) ÷ 660 = 0.9212', async () => {
    now(local('15:00:10'))
    const a = workCenter({ current: LONG_DAY, counts: 30 })
    // 30 a minute against 37.5 is 0.80; against 30 it is 1.00
    job(a, local('06:00'), local('09:20'), { ideal: 37.5 })
    job(a, local('09:20'), local('14:00'))
    await unplannedStop(a, local('10:00'), local('11:00'))
    const { wc: b } = workCenterB()
    await unplannedStop(b, local('10:00'), local('14:00'))

    const current = await currentOf()

    expect(current.productivity).toBeCloseTo(608 / 660, 10)
    expect(current.productivity).toBeCloseTo(0.9212, 4)
  })

  it("previous composes each work center's previous shift with the same rules", async () => {
    // A ran the night 22:00–06:00 with an hour down at 27 a minute; B ran 22:00–02:00 at 30
    const a = workCenter({ previous: NIGHT, counts: 27 })
    job(a, local('22:00', '2026-11-22'), local('06:00'))
    await unplannedStop(a, local('02:00'), local('03:00'))
    job(a, local('06:00'), null)
    const b = workCenter({ previous: NIGHT, counts: 30 })
    job(b, local('22:00', '2026-11-22'), local('02:00'))
    job(b, local('06:00'), null)

    const previous = (await plant()).oee?.previous as Ratios

    // (420 + 240) ÷ (480 + 240); (0.9 × 420 + 1 × 240) ÷ 660; quality 1; OEE 618 ÷ 720
    expect(previous.status).toBe('ok')
    expect(previous.availability).toBeCloseTo(660 / 720, 10)
    expect(previous.productivity).toBeCloseTo(618 / 660, 10)
    expect(previous.quality).toBeCloseTo(1, 10)
    expect(previous.oee).toBeCloseTo(618 / 720, 10)
  })

  it('the answer is { data: { oee: { current, previous, workCenterCount }, states, shifts, errors } }; current has the status, the four ratios and asOf; there is no hourly part', async () => {
    job(workCenter(), local('06:00'), null)

    const res = await get()

    expect(Object.keys(res.body)).toEqual(['data', 'meta'])
    expect(res.body.meta).toEqual({ serverTime: iso(local('10:42:11')) })
    expect(Object.keys(res.body.data)).toEqual(['oee', 'states', 'shifts', 'errors'])
    expect(Object.keys(res.body.data.oee)).toEqual(['current', 'previous', 'workCenterCount'])
    expect(res.body.data.oee.current).toEqual({
      status: 'ok',
      oee: 1,
      availability: 1,
      productivity: 1,
      quality: 1,
      asOf: iso(local('10:42')),
    })
    expect(res.body.data.oee.previous).toBeNull()
    expect(res.body.data.errors).toEqual([])
    expect(JSON.stringify(res.body)).not.toMatch(/bucket|hour/i)
  })

  it('a job ratio of 1.10 when the policy forbids productivity over 100% → counts as 1.00', async () => {
    await PerformanceRuntimePolicy.create({ workCenterId: null, allowProductivityOver100: false })
    job(workCenter({ counts: 33 }), local('06:00'), null)
    job(workCenter({ counts: 27 }), local('06:00'), null)

    const current = await currentOf()

    // (1.00 × 282 + 0.90 × 282) ÷ 564
    expect(current.productivity).toBeCloseTo(0.95, 10)
  })

  it('a job ratio of 1.10 when the policy allows it → counts as 1.10', async () => {
    await PerformanceRuntimePolicy.create({ workCenterId: null, allowProductivityOver100: true })
    job(workCenter({ counts: 33 }), local('06:00'), null)
    job(workCenter({ counts: 27 }), local('06:00'), null)

    const current = await currentOf()

    // (1.10 × 282 + 0.90 × 282) ÷ 564
    expect(current.productivity).toBeCloseTo(1, 10)
  })

  it('no work center with a job order → current.status no_context, never 0', async () => {
    workCenter()
    workCenter()

    const { oee } = await plant()

    expect(oee?.current.status).toBe('no_context')
    expect(oee?.workCenterCount).toBe(0)
  })

  it('no work center with a current shift → current.status no_context and previous null', async () => {
    job(workCenter({ current: null, previous: NIGHT }), local('22:00', '2026-11-22'), null)

    const { oee } = await plant()

    expect(oee?.current.status).toBe('no_context')
    expect(oee?.previous).toBeNull()
    expect(oee?.workCenterCount).toBe(0)
  })

  it('a work center whose job started 2 minutes ago beside one that ran 4 hours, with different row OEEs → the first weighs 2 minutes in every sum, and the plant OEE is not the mean of the rows', async () => {
    // X: 2 minutes at 15 a minute (OEE 0.5); Y: 240 minutes at 30 (OEE 1)
    job(workCenter({ counts: 15 }), local('10:40'), null)
    job(workCenter({ counts: 30 }), local('06:42'), null)

    const current = await currentOf()

    // (0.5 × 2 + 1 × 240) ÷ 242, availability 1, quality 1
    expect(current.oee).toBeCloseTo(241 / 242, 10)
    expect(current.oee).not.toBeCloseTo((0.5 + 1) / 2, 2)
  })
})

// ── States and shifts ───────────────────────────────────────────────────────

describe('GET /monitoring/plant: states and shifts', () => {
  it('2 running, 1 unplanned stop, 1 planned stop past its plannedEndAt, 1 idle without a current shift → { running: 2, unplanned_stop: 1, planned_stop: 1, idle: 1, total: 5, overrunPlannedStops: 1 }', async () => {
    const changeover = await reason('Changeover')
    job(workCenter(), local('06:00'), null)
    job(workCenter(), local('06:00'), null)
    const stopped = workCenter()
    job(stopped, local('06:00'), null)
    await unplannedStop(stopped, local('10:20'), null)
    const paused = workCenter()
    job(paused, local('06:00'), null)
    await plannedStop(paused, changeover._id, local('09:00'), null, local('10:00'))
    workCenter({ current: null })

    const { states } = await plant()

    expect(states).toEqual({
      running: 2,
      unplanned_stop: 1,
      planned_stop: 1,
      idle: 1,
      total: 5,
      overrunPlannedStops: 1,
    })
  })

  it("states come from one batched stop read and one batched job read, counted in deriveState's order", async () => {
    const changeover = await reason('Changeover')
    const ids = [workCenter(), workCenter()]
    job(ids[0] as string, local('06:00'), null)
    // A planned stop beside an unplanned one: the planned stop decides
    await plannedStop(ids[1] as string, changeover._id, local('10:00'), null, local('11:00'))
    await unplannedStop(ids[1] as string, local('10:10'), null)
    await plant()
    const stops = vi.spyOn(stopsRepository, 'findMonitoringStops')
    const jobs = vi.spyOn(productionClient, 'findWorkCenterJobs')

    // The passes are cached by the first request, so only the states read now
    const { states } = await plant()

    expect(stops).toHaveBeenCalledOnce()
    expect([...(stops.mock.calls[0]?.[0] ?? [])].sort()).toEqual([...ids].sort())
    expect(jobs).toHaveBeenCalledOnce()
    expect(states).toMatchObject({ running: 1, planned_stop: 1, unplanned_stop: 0, total: 2 })
  })

  it('an active planned stop whose plannedEndAt equals asOf → not counted in overrunPlannedStops; one a second before it is', async () => {
    const changeover = await reason('Changeover')
    const [onTime, late] = [workCenter(), workCenter()]
    await plannedStop(onTime, changeover._id, local('10:00'), null, local('10:42:11'))
    await plannedStop(late, changeover._id, local('10:00'), null, local('10:42:10'))

    const { states } = await plant()

    expect(states).toMatchObject({ planned_stop: 2, overrunPlannedStops: 1 })
  })

  it('shifts → the distinct current shifts with how many work centers run each', async () => {
    workCenter({ current: MORNING })
    workCenter({ current: MORNING })
    workCenter({ current: DAY })
    workCenter({ current: null })

    const { shifts } = await plant()

    expect(shifts).toEqual([
      {
        shiftId: MORNING.shiftId,
        name: 'Morning',
        startedAt: MORNING.startedAt,
        endsAt: MORNING.endsAt,
        workCenterCount: 2,
      },
      {
        shiftId: DAY.shiftId,
        name: 'Day',
        startedAt: DAY.startedAt,
        endsAt: DAY.endsAt,
        workCenterCount: 1,
      },
    ])
  })

  it('one monitoring.read line per request with the endpoint, the number of work centers, the downstream calls, the cache hits and misses, the passes computed and each part duration', async () => {
    job(workCenter({ previous: NIGHT }), local('06:00'), null)
    job(workCenter(), local('06:00'), null)
    const info: MockInstance = vi.spyOn(logger, 'info')

    await plant()

    const lines = logged(info, 'monitoring.read')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      event: 'monitoring.read',
      endpoint: 'plant',
      workCenters: 2,
      durationMs: expect.any(Number),
      downstreamCalls: { 'work-center': expect.any(Number), production: expect.any(Number) },
      cacheHits: expect.any(Number),
      cacheMisses: expect.any(Number),
      // Two current-shift passes and one previous-shift pass
      passes: 3,
      sections: { oee: expect.any(Number), states: expect.any(Number), shifts: expect.any(Number) },
    })
  })
})

// ── Edge cases ──────────────────────────────────────────────────────────────

describe('GET /monitoring/plant: edge cases', () => {
  it('[HIGH] a work center without a current shift → left out of oee, while its state still counts in states (Review Focus 1)', async () => {
    job(workCenter({ counts: 30 }), local('06:00'), null)
    const off = workCenter({ current: null, counts: 0 })
    job(off, local('06:00'), null)

    const { oee, states } = await plant()

    expect(oee?.workCenterCount).toBe(1)
    expect(oee?.current.productivity).toBeCloseTo(1, 10)
    expect(states).toMatchObject({ running: 2, total: 2 })
  })

  it('[HIGH] Morning 06:00–14:00 and Day 07:00–19:00 → shifts lists both, and the OEE composes each work center inside its own shift, their times added (Review Focus 4)', async () => {
    job(workCenter({ current: MORNING }), local('05:00'), null)
    const day = workCenter({ current: DAY })
    job(day, local('05:00'), null)
    await unplannedStop(day, local('08:00'), local('09:00'))

    const { oee, shifts } = await plant()

    expect(shifts?.map(s => s.name)).toEqual(['Morning', 'Day'])
    // Morning 282 minutes planned and run; Day 222 planned from 07:00, 162 run
    expect(oee?.current.availability).toBeCloseTo((282 + 162) / (282 + 222), 10)
  })

  it('[HIGH] several job orders in one shift, one started before the shift → each enters with its own run time and ratio, clipped to the shift', async () => {
    const wc = workCenter({ counts: 30 })
    // 0.80 from 05:00 to 08:00, of which 120 minutes are in the shift; then 1.00 for 162 minutes
    job(wc, local('05:00'), local('08:00'), { ideal: 37.5 })
    job(wc, local('08:00'), null)

    const current = await currentOf()

    expect(current.productivity).toBeCloseTo((0.8 * 120 + 1 * 162) / 282, 10)
    expect(current.availability).toBeCloseTo(1, 10)
  })

  it('[HIGH] a job order in the shift whose whole time was downtime → its planned time lowers availability and it adds nothing to productivity or quality', async () => {
    job(workCenter({ counts: 30 }), local('06:00'), null)
    const down = workCenter({ counts: 0 })
    job(down, local('06:00'), null)
    await unplannedStop(down, local('06:00'), null)

    const current = await currentOf()

    expect(current.availability).toBeCloseTo(282 / 564, 10)
    expect(current.productivity).toBeCloseTo(1, 10)
    expect(current.quality).toBeCloseTo(1, 10)
    expect(current.oee).toBeCloseTo(0.5, 10)
  })

  it('[HIGH] a job with 120 min run time and 0 output → productivity sums gain 0 × 120 in the numerator and 120 in the denominator', async () => {
    job(workCenter({ counts: 30 }), local('06:00'), local('08:00'))
    job(workCenter({ counts: 0 }), local('06:00'), local('08:00'))

    const current = await currentOf()

    expect(current.availability).toBeCloseTo(1, 10)
    expect(current.productivity).toBeCloseTo((1 * 120 + 0 * 120) / 240, 10)
    expect(current.quality).toBeCloseTo(1, 10)
  })

  it('[Ruling 59] a job order whose productivity cannot be calculated (its product has no standard) beside one at 0.90 → plant productivity 0.90, not lowered by it; availability and quality unchanged', async () => {
    job(workCenter({ counts: 27 }), local('06:00'), null)
    const missing = workCenter({ counts: 30 })
    floor.standards.set(job(missing, local('06:00'), null), [])

    const { oee } = await plant()

    // Both ran all of their 282 planned minutes; only the first job weighs in productivity
    expect(oee?.current.availability).toBeCloseTo(1, 10)
    expect(oee?.current.productivity).toBeCloseTo(0.9, 10)
    expect(oee?.current.quality).toBeCloseTo(1, 10)
    expect(oee?.current.oee).toBeCloseTo(0.9, 10)
    expect(oee?.workCenterCount).toBe(2)
  })

  it('[Ruling 59] the work centers whose current-shift productivity had a job order that cannot be calculated → one oee entry in errors with monitoring.productivity_not_calculable and their ids, its message in every language', async () => {
    job(workCenter(), local('06:00'), null)
    const missing = [workCenter(), workCenter()]
    for (const id of missing) floor.standards.set(job(id, local('06:00'), null), [])

    for (const language of ['en', 'tr']) {
      const res = await get().set('accept-language', language)

      expect(res.status).toBe(200)
      expect(res.body.data.oee).not.toBeNull()
      expect(res.body.data.errors).toEqual([
        {
          part: 'oee',
          code: 'monitoring.productivity_not_calculable',
          workCenterIds: missing,
          message: translation(language).monitoring?.productivity_not_calculable,
        },
      ])
      expect(res.body.data.errors[0].message).toEqual(expect.any(String))
    }
  })

  it('[Ruling 59] a job with run time and 0 output can be calculated → it counts with ratio 0 and is not named in errors', async () => {
    job(workCenter({ counts: 30 }), local('06:00'), local('08:00'))
    job(workCenter({ counts: 0 }), local('06:00'), local('08:00'))

    const data = await plant()

    expect(data.oee?.current.productivity).toBeCloseTo((1 * 120 + 0 * 120) / 240, 10)
    expect(data.errors).toEqual([])
  })

  it('[Ruling 60] every work center has job time and no run time → availability 0, productivity null, quality null, OEE 0; status ok', async () => {
    for (const _ of [1, 2]) {
      const down = workCenter({ counts: 0 })
      job(down, local('06:00'), null)
      await unplannedStop(down, local('06:00'), null)
    }

    const { oee } = await plant()

    expect(oee?.current).toEqual({
      status: 'ok',
      oee: 0,
      availability: 0,
      productivity: null,
      quality: null,
      asOf: iso(local('10:42')),
    })
    expect(oee?.workCenterCount).toBe(2)
  })

  it('[Ruling 60] run time with no job order in the productivity weights (its only job cannot be calculated) → availability 1, productivity null, quality null, OEE null; status ok', async () => {
    const wc = workCenter({ counts: 30 })
    floor.standards.set(job(wc, local('06:00'), null), [])

    const current = await currentOf()

    expect(current).toEqual({
      status: 'ok',
      oee: null,
      availability: 1,
      productivity: null,
      quality: null,
      asOf: iso(local('10:42')),
    })
  })

  it('[Ruling 60] every job ran and produced nothing → productivity 0, quality null, OEE 0: there is no good output', async () => {
    job(workCenter({ counts: 0 }), local('06:00'), null)
    job(workCenter({ counts: 0 }), local('06:00'), null)

    const current = await currentOf()

    expect(current).toEqual({
      status: 'ok',
      oee: 0,
      availability: 1,
      productivity: 0,
      quality: null,
      asOf: iso(local('10:42')),
    })
  })

  it('[Ruling 60] no work center with a job order → no_context; productivity and quality null, availability and OEE 0 as before', async () => {
    workCenter()

    const current = await currentOf()

    expect(current).toMatchObject({
      status: 'no_context',
      oee: 0,
      availability: 0,
      productivity: null,
      quality: null,
    })
  })

  it('[HIGH] a job with 120 min job time and 0 run time → availability counts 120 planned minutes with no run; productivity and quality get no weight from it', async () => {
    job(workCenter({ counts: 30 }), local('06:00'), local('08:00'))
    const stopped = workCenter({ counts: 0 })
    job(stopped, local('06:00'), local('08:00'))
    await unplannedStop(stopped, local('06:00'), local('08:00'))

    const current = await currentOf()

    expect(current.availability).toBeCloseTo(120 / 240, 10)
    expect(current.productivity).toBeCloseTo(1, 10)
    expect(current.quality).toBeCloseTo(1, 10)
  })

  it('[HIGH] no current-shift pass is computed when GET /monitoring/work-centers has just computed the same work centers (the summary part is shared)', async () => {
    job(workCenter({ previous: NIGHT }), local('06:00'), null)
    job(workCenter({ previous: NIGHT }), local('06:00'), null)
    const system = caller({ id: SYSTEM_IDENTITY, permissions: ['*'] })
    await getFrom(app(system), '/monitoring/work-centers', { include: 'oee,oeePrevious' })
    const info: MockInstance = vi.spyOn(logger, 'info')
    now(local('10:42:25'))

    await plant()

    expect(logged(info, 'monitoring.read')[0]?.passes).toBe(0)
  })

  it('[HIGH] A and B on Morning now, C with no shift now but a shift last night → oee.current and oee.previous both compose A and B only; C counts in states', async () => {
    for (let i = 0; i < 2; i++) {
      const wc = workCenter({ previous: NIGHT, counts: 30 })
      job(wc, local('22:00', '2026-11-22'), local('06:00'))
      job(wc, local('06:00'), null)
    }
    // C ran the night with a 4-hour breakdown, which would pull previous availability down
    const c = workCenter({ current: null, previous: NIGHT, counts: 30 })
    job(c, local('22:00', '2026-11-22'), local('06:00'))
    await unplannedStop(c, local('01:00'), local('05:00'))

    const { oee, states } = await plant()

    expect(oee?.workCenterCount).toBe(2)
    expect(oee?.current.availability).toBeCloseTo(1, 10)
    expect(oee?.previous?.availability).toBeCloseTo(1, 10)
    expect(states?.total).toBe(3)
  })

  it('[HIGH] telemetry stops answering → 200 with oee null and its error, states and shifts present', async () => {
    job(workCenter(), local('06:00'), null)
    floor.failing.set('/internal/v1/historian/summaries:batch', 503)
    const warn: MockInstance = vi.spyOn(logger, 'warn')

    const res = await get()

    expect(res.status).toBe(200)
    expect(res.body.data.oee).toBeNull()
    expect(res.body.data.errors).toEqual([
      { part: 'oee', code: 'monitoring.section_unavailable', message: expect.any(String) },
    ])
    expect(res.body.data.states).toMatchObject({ running: 1, total: 1 })
    expect(res.body.data.shifts).toHaveLength(1)
    expect(logged(warn, 'monitoring.section_failed')).toHaveLength(1)
  })

  it('a TypeError thrown in a part → one error.unexpected line at error level with its stack; the answer is unchanged: that part null with monitoring.section_unavailable', async () => {
    job(workCenter(), local('06:00'), null)
    vi.spyOn(stopsRepository, 'findMonitoringStops').mockRejectedValue(
      new TypeError('stops is not iterable'),
    )
    const warn: MockInstance = vi.spyOn(logger, 'warn')
    const error: MockInstance = vi.spyOn(logger, 'error')

    const data = await plant()

    expect(data.states).toBeNull()
    expect(data.oee?.workCenterCount).toBe(1)
    expect(data.shifts).toHaveLength(1)
    expect(data.errors.map(e => [e.part, e.code])).toEqual([
      ['states', 'monitoring.section_unavailable'],
    ])
    expect(logged(error, 'error.unexpected')).toEqual([
      expect.objectContaining({
        endpoint: 'plant',
        part: 'states',
        error: 'stops is not iterable',
        stack: expect.stringContaining('TypeError: stops is not iterable'),
      }),
    ])
    expect(logged(warn, 'monitoring.section_failed')).toEqual([])
  })

  it('[HIGH] production stops answering → 200 with states null and oee null with their errors, shifts present', async () => {
    job(workCenter(), local('06:00'), null)
    for (const path of [
      '/internal/v1/work-center-jobs:batch',
      '/internal/v1/job-order-windows:batch',
      '/internal/v1/product-standards/timelines:batch',
      '/internal/v1/job-order-records:batch',
    ]) {
      floor.failing.set(path, 503)
    }

    const data = await plant()

    expect(data.oee).toBeNull()
    expect(data.states).toBeNull()
    expect(data.shifts).toHaveLength(1)
    expect(data.errors.map(e => [e.part, e.code])).toEqual([
      ['oee', 'monitoring.section_unavailable'],
      ['states', 'monitoring.section_unavailable'],
    ])
  })

  it('[Ruling 32] A and B beside a count-based work center bound to a speed tag → oee.current is the composition of A and B alone, workCenterCount 2, and errors names the one left out with error.tag_kind_mismatch', async () => {
    now(local('15:00:10'))
    const { wc: a } = workCenterA()
    await unplannedStop(a, local('09:00'), local('10:00'))
    const { wc: b } = workCenterB()
    await unplannedStop(b, local('10:00'), local('14:00'))
    const broken = workCenter({ current: LONG_DAY })
    job(broken, local('06:00'), local('14:00'))
    // Telemetry's answer when produced counts are asked of a tag that is not a counter
    floor.tagErrors.set(counterOf(broken), 'historian.counter_only')

    const res = await get()

    expect(res.status).toBe(200)
    const { oee, errors, states } = res.body.data as PlantAnswer
    // The figures of the first test of this file, which composes A and B with C adding nothing
    expect(oee?.current.status).toBe('ok')
    expect(oee?.current.availability).toBeCloseTo(660 / 960, 10)
    expect(oee?.current.productivity).toBeCloseTo(606 / 660, 10)
    expect(oee?.current.quality).toBeCloseTo(596.16 / 606, 10)
    expect(oee?.current.oee).toBeCloseTo(596.16 / 960, 10)
    expect(oee?.workCenterCount).toBe(2)
    expect(errors).toEqual([
      {
        part: 'oee',
        code: 'error.tag_kind_mismatch',
        workCenterIds: [broken],
        message: expect.stringContaining('tag'),
      },
    ])
    expect(states?.total).toBe(3)
  })

  it("[Ruling 32] a work center left out of the current shift is left out of the previous shift's figure too, with one entry for its code", async () => {
    const a = workCenter({ previous: NIGHT })
    job(a, local('22:00', '2026-11-22'), local('06:00'))
    job(a, local('06:00'), null)
    const broken = workCenter({ previous: NIGHT })
    job(broken, local('22:00', '2026-11-22'), local('06:00'))
    job(broken, local('06:00'), null)
    floor.tagErrors.set(counterOf(broken), 'historian.counter_only')

    const data = await plant()

    // A ran at its standard all along in both shifts, so A alone is 100%
    for (const ratios of [data.oee?.current, data.oee?.previous]) {
      expect(ratios?.status).toBe('ok')
      expect(ratios?.oee).toBeCloseTo(1, 10)
    }
    expect(data.oee?.workCenterCount).toBe(1)
    expect(data.errors).toEqual([
      {
        part: 'oee',
        code: 'error.tag_kind_mismatch',
        workCenterIds: [broken],
        message: expect.any(String),
      },
    ])
  })

  it('[Ruling 32] every work center with a shift now left out → oee null, with the entry naming them all', async () => {
    const ids = [workCenter(), workCenter()]
    for (const id of ids) {
      job(id, local('06:00'), null)
      floor.tagErrors.set(counterOf(id), 'historian.counter_only')
    }

    const data = await plant()

    expect(data.oee).toBeNull()
    expect(data.errors).toEqual([
      {
        part: 'oee',
        code: 'error.tag_kind_mismatch',
        workCenterIds: ids,
        message: expect.any(String),
      },
    ])
    expect(data.states).toMatchObject({ running: 2 })
  })

  it("[HIGH] the current shift's passes load in the current shift's lane and the previous shift's as history (owner, 2026-11-30)", async () => {
    const wc = workCenter({ previous: NIGHT })
    job(wc, local('06:00'), null)
    const passes = vi.spyOn(passCache, 'getPasses')

    await plant()

    const lanes = passes.mock.calls.map(([requests]) => [
      requests[0]?.from,
      requests[0] && passCache.passLoadOf(requests[0]),
    ])
    expect(lanes).toEqual(
      expect.arrayContaining([
        [local('06:00'), 'currentShift'],
        [local('22:00', '2026-11-22'), 'history'],
      ]),
    )
    expect(lanes).toHaveLength(2)
  })

  it('[Ruling 27] only the previous-shift passes failing → previous null with the oee error, current present', async () => {
    const wc = workCenter({ previous: NIGHT })
    job(wc, local('22:00', '2026-11-22'), local('06:00'))
    job(wc, local('06:00'), null)
    // Production refuses the windows of the night only
    const stubbed = globalThis.fetch
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      const night = (body.items ?? []).some(
        (i: { to?: string }) => i.to !== undefined && Date.parse(i.to) <= local('06:00').getTime(),
      )
      if (new URL(url).pathname === '/internal/v1/job-order-windows:batch' && night) {
        return { ok: false, status: 503, json: async () => ({ error: { code: 'down' } }) }
      }
      return stubbed(url, init)
    })

    const data = await plant()

    expect(data.oee?.current.status).toBe('ok')
    expect(data.oee?.previous).toBeNull()
    expect(data.errors).toEqual([
      { part: 'oee', code: 'monitoring.section_unavailable', message: expect.any(String) },
    ])
  })
})

// ── Scope and permission ────────────────────────────────────────────────────

describe('GET /monitoring/plant: scope and permission', () => {
  it('[CRITICAL] a user with readPlantMetrics and workCenterIds: [] → the whole plant: every active physical work center, from getActivePhysicalIds', async () => {
    const ids = [workCenter(), workCenter(), workCenter()]
    for (const id of ids) job(id, local('06:00'), null)

    const data = await plant(caller({ workCenterIds: [] }))

    expect(callsTo('/internal/v1/work-centers/active-physical')).toHaveLength(1)
    expect(data.states?.total).toBe(3)
    expect(data.oee?.workCenterCount).toBe(3)
    expect(data.shifts?.[0]?.workCenterCount).toBe(3)
  })

  it('[CRITICAL] a user with every section permission and every work center but without readPlantMetrics → 403 auth.insufficient_permissions', async () => {
    const ids = [workCenter(), workCenter()]
    const permissions = PRIVILEGES.map(p => p.code).filter(code => code !== 'readPlantMetrics')

    const res = await get(caller({ permissions, workCenterIds: ids }))

    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('auth.insufficient_permissions')
    expect(floor.calls).toEqual([])
  })

  it('[CRITICAL] the system admin, whose role holds every PRIVILEGES code → 200', async () => {
    workCenter()

    const res = await get(caller({ permissions: PRIVILEGES.map(p => p.code) }))

    expect(res.status).toBe(200)
  })

  it('[CRITICAL] a visible virtual work center whose contributors are A and B → changes nothing in oee, states or shifts', async () => {
    const [a, b] = [workCenter(), workCenter()]
    job(a, local('06:00'), null)
    job(b, local('06:00'), null)
    const line = virtualWorkCenter()
    const contributors = floor.workCenters.get(line)
    if (contributors) contributors.snapshot.metricComposition = { contributors: [a, b] }

    const data = await plant(caller({ workCenterIds: [a, b, line] }))

    expect(data.oee?.workCenterCount).toBe(2)
    expect(data.states?.total).toBe(2)
    expect(data.shifts?.[0]?.workCenterCount).toBe(2)
    expect(JSON.stringify(floor.calls)).not.toContain(line)
  })

  it('[CRITICAL] an archived work center → left out', async () => {
    job(workCenter(), local('06:00'), null)
    const archived = workCenter({ snapshot: { status: 'archived' } })
    job(archived, local('06:00'), null)

    const data = await plant()

    expect(data.states?.total).toBe(1)
    expect(data.oee?.workCenterCount).toBe(1)
    expect(JSON.stringify(floor.calls)).not.toContain(archived)
  })
})
