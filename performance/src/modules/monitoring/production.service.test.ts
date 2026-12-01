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
import { initI18n } from '../../core/loaders/i18n.js'
import { callDeadlineMs } from '../../lib/internal-api/deadlines.js'
import { forgetCurrentShifts, getShiftOccurrences } from '../../lib/internal-api/shift.client.js'
import * as workCenterClient from '../../lib/internal-api/work-center.client.js'
import { logger } from '../../lib/logger.js'
import { closeRedis, initRedis, redisClient } from '../../lib/redis.js'
import { counterOf, type Floor, occurrence, oid } from '../oee/_test-floor.js'
import { KeptPass } from '../oee/kept-pass.model.js'
import { dropAllKept } from '../oee/kept-passes.js'
import type { PassRequest } from '../oee/oee.compute.js'
import * as oeeLoad from '../oee/oee.load.js'
import * as passCache from '../oee/pass.cache.js'
import { passLoadLimits } from '../oee/pass.cache.js'
import { bootstrapSystemReasons } from '../reason/reason.bootstrap.js'
import { UnplannedStop } from '../unplanned-stop/unplanned-stop.model.js'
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
  now,
  type Occurrence,
  plannedStop,
  reason,
  scrap,
  startFloor,
  unplannedStop,
  upcomingPlannedStop,
  virtualWorkCenter,
  workCenter,
} from './_test-plant.js'
import productionRoutes from './production.routes.js'
import { readProduction } from './production.service.js'
import { type MonitoringRange, resolveRange } from './range.js'

const IDEAL = 30

type Bucket = {
  from: string
  to: string
  label: string | null
  outsideShifts?: boolean
  good: number
  plan: number
  scrap: number
}
type Totals = {
  good: number
  plan: number
  scrap: number
  planMinutes: number
  planAtEnd: number | null
  forecastAtEnd: number | null
}
type Series = { uom: string | null; buckets: Bucket[]; totals: Totals }
type Answer = {
  range: { name: string; from: string; to: string; end: string } | null
  step: { kind: string; seconds?: number } | null
  series: Series[]
  asOf: string | null
  errors: Array<{ part: string; code: string; workCenterIds: string[]; message: string }>
}

let floor: Floor
let i18n: RequestHandler

const get = (range: string | undefined, user: Caller = caller()) =>
  getFrom(appFor(user, i18n, [productionRoutes]), '/monitoring/production', range ? { range } : {})

const answer = async (range: string, user?: Caller): Promise<Answer> => {
  const res = await get(range, user)
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body.data as Answer
}

const seriesOf = (data: Answer, uom: string) => data.series.find(s => s.uom === uom) as Series

// The pcs forecast as the service gives it, before JSON
const serviceForecast = async () =>
  (await readProduction('currentShift')).answer.series.find(s => s.uom === 'pcs')?.totals
    .forecastAtEnd

const sum = (buckets: Bucket[], field: 'good' | 'plan' | 'scrap') =>
  buckets.reduce((total, b) => total + b[field], 0)

// A work center on the Morning shift (unless told otherwise) with a job order running since 06:00
const running = (setup: Parameters<typeof workCenter>[0] = {}, start = local('06:00')) => {
  const wc = workCenter(setup)
  return { wc, job: job(wc, start, null) }
}

// Morning 06:00–14:00 on each of the seven days of last7Days, 2026-11-17 to 2026-11-23
const morningsOfTheWeek = (): Occurrence[] =>
  ['17', '18', '19', '20', '21', '22', '23'].map(d =>
    occurrence(local('06:00', `2026-11-${d}`), local('14:00', `2026-11-${d}`), 'Morning'),
  )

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
  await dropAllKept('test')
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

// ── Units and totals ────────────────────────────────────────────────────────

describe('GET /monitoring/production: units and totals', () => {
  it("three work centers in pcs → one series with uom 'pcs'; totals.good is the sum of the work centers' good", async () => {
    // 06:00–10:42 is 282 minutes of each job
    running({ counts: 30 })
    running({ counts: 28 })
    running({ counts: 25 })

    const data = await answer('currentShift')

    expect(data.series.map(s => s.uom)).toEqual(['pcs'])
    expect(seriesOf(data, 'pcs').totals.good).toBe(30 * 282 + 28 * 282 + 25 * 282)
    expect(seriesOf(data, 'pcs').totals.plan).toBe(3 * IDEAL * 282)
  })

  it("one more work center in m → a second series; each series' planMinutes is its plan ÷ its rates, summed", async () => {
    running({ counts: 30 })
    running({ counts: 28 })
    running({ counts: 25 })
    const metres = workCenter({ counts: 12 })
    job(metres, local('06:00'), null, { uom: 'm', ideal: 10 })

    const data = await answer('currentShift')

    expect(data.series.map(s => s.uom).sort()).toEqual(['m', 'pcs'])
    const pcs = seriesOf(data, 'pcs').totals
    const m = seriesOf(data, 'm').totals
    expect(pcs.planMinutes).toBe(pcs.plan / IDEAL)
    expect(pcs.planMinutes).toBe(3 * 282)
    expect(m).toMatchObject({ good: 12 * 282, plan: 10 * 282, planMinutes: 282 })
  })

  it("a work center that changes product and unit within the range → each job order adds to its own unit's series", async () => {
    const wc = workCenter({ counts: 30 })
    job(wc, local('06:00'), local('08:00'))
    job(wc, local('08:00'), null, { uom: 'm', ideal: 10 })

    const data = await answer('currentShift')

    expect(seriesOf(data, 'pcs').totals).toMatchObject({ good: 3600, plan: 3600, planMinutes: 120 })
    expect(seriesOf(data, 'm').totals).toMatchObject({
      good: 30 * 162,
      plan: 10 * 162,
      planMinutes: 162,
    })
  })

  it("the buckets' good, plan and scrap sum to the totals, each bucket holding its own values, not cumulative ones; scrap is given per bucket and in the totals", async () => {
    const { job: jo } = running({ counts: 30 })
    scrap(jo, 100, local('07:30'), local('07:40'))

    const pcs = seriesOf(await answer('currentShift'), 'pcs')

    expect(sum(pcs.buckets, 'good')).toBe(pcs.totals.good)
    expect(sum(pcs.buckets, 'plan')).toBe(pcs.totals.plan)
    expect(sum(pcs.buckets, 'scrap')).toBe(pcs.totals.scrap)
    expect(pcs.totals).toMatchObject({ good: 8460 - 100, plan: 8460, scrap: 100 })
    expect(pcs.buckets.slice(0, 2).map(b => b.plan)).toEqual([600, 600])
    expect(pcs.buckets[4]).toEqual({
      from: iso(local('07:20')),
      to: iso(local('07:40')),
      label: null,
      good: 500,
      plan: 600,
      scrap: 100,
    })
    expect(pcs.buckets.at(-1)).toMatchObject({ from: iso(local('10:40')), plan: 60 })
  })

  it('planAtEnd = plan to now + Σ planToEnd of the running job orders, less the planned stops on record before their shift end', async () => {
    const changeover = await reason('Changeover')
    running()
    const { wc: b } = running()
    await upcomingPlannedStop(b, changeover._id, local('12:00'), local('12:30'))

    const pcs = seriesOf(await answer('currentShift'), 'pcs')

    // Plan to now 2 × 30 × 282; to 14:00 is 198 minutes, 30 of them planned stop on B
    expect(pcs.totals.plan).toBe(16920)
    expect(pcs.totals.planAtEnd).toBe(16920 + IDEAL * 198 + IDEAL * (198 - 30))
  })

  it("forecastAtEnd = planAtEnd × good ÷ plan, unrounded: the canvas's good 10,620, plan 11,280 and planAtEnd 19,200 → 18,076.6", async () => {
    // A 06:00–16:40 shift at 12:16: 376 minutes planned so far and 264 to come, at 30 a minute
    now(local('12:16:10'))
    const long = occurrence(local('06:00'), local('16:40'), 'Long')
    const { job: jo } = running({ current: long, counts: 30 })
    scrap(jo, 660, local('07:00'), local('08:00'))

    const pcs = seriesOf(await answer('currentShift'), 'pcs')

    expect(pcs.totals).toMatchObject({ good: 10620, plan: 11280, planAtEnd: 19200 })
    expect(pcs.totals.forecastAtEnd).toBeCloseTo((19200 * 10620) / 11280, 9)
    expect(pcs.totals.forecastAtEnd).toBeCloseTo(18076.6, 1)
  })
})

// ── Ranges and steps ────────────────────────────────────────────────────────

describe('GET /monitoring/production: ranges and steps', () => {
  it("currentShift on an 8-hour shift → step { kind: 'time', seconds: 1200 }, 20-minute buckets from its start with label null, range from its start to now floored to 30 s and end at its end, asOf the range's to", async () => {
    running()

    const data = await answer('currentShift')

    expect(data.range).toEqual({
      name: 'currentShift',
      from: iso(local('06:00')),
      to: iso(local('10:42')),
      end: iso(local('14:00')),
    })
    expect(data.step).toEqual({ kind: 'time', seconds: 1200 })
    expect(data.asOf).toBe(iso(local('10:42')))
    const buckets = seriesOf(data, 'pcs').buckets
    expect(buckets).toHaveLength(15)
    expect(buckets.slice(0, 3).map(b => [b.from, b.to])).toEqual([
      [iso(local('06:00')), iso(local('06:20'))],
      [iso(local('06:20')), iso(local('06:40'))],
      [iso(local('06:40')), iso(local('07:00'))],
    ])
    expect(buckets.at(-1)).toMatchObject({ from: iso(local('10:40')), to: iso(local('10:42')) })
    expect(buckets.every(b => b.label === null)).toBe(true)
  })

  it("today → step { kind: 'time', seconds: 3600 }, plant-local hourly buckets from plant midnight, the last partial", async () => {
    running()

    const data = await answer('today')

    expect(data.range).toEqual({
      name: 'today',
      from: iso(local('00:00')),
      to: iso(local('10:42')),
      end: iso(local('00:00', '2026-11-24')),
    })
    expect(data.step).toEqual({ kind: 'time', seconds: 3600 })
    const buckets = seriesOf(data, 'pcs').buckets
    expect(buckets).toHaveLength(11)
    expect(buckets[0]).toMatchObject({
      from: iso(local('00:00')),
      to: iso(local('01:00')),
      plan: 0,
    })
    expect(buckets[6]).toMatchObject({
      from: iso(local('06:00')),
      to: iso(local('07:00')),
      plan: 1800,
    })
    expect(buckets.at(-1)).toMatchObject({ from: iso(local('10:00')), to: iso(local('10:42')) })
  })

  it("last7Days → step { kind: 'shift' }, one bucket per shift occurrence of the six previous plant days and today; the occurrences are read with the range's own from and to", async () => {
    const wc = workCenter({ occurrences: morningsOfTheWeek() })
    job(wc, local('22:00', '2026-11-16'), null)

    const data = await answer('last7Days')

    expect(data.range).toEqual({
      name: 'last7Days',
      from: iso(local('00:00', '2026-11-17')),
      to: iso(local('10:42')),
      end: iso(local('00:00', '2026-11-24')),
    })
    expect(data.step).toEqual({ kind: 'shift' })
    // Ruling 57: the job order runs through the nights, so each part outside Morning is a step
    // of its own, labelled with the plant date it starts on
    expect(seriesOf(data, 'pcs').buckets.map(b => [b.label, b.outsideShifts])).toEqual([
      ['2026-11-17', true],
      ...['17', '18', '19', '20', '21', '22'].flatMap(d => [
        [`Morning 2026-11-${d}`, false],
        [`2026-11-${d}`, true],
      ]),
      ['Morning 2026-11-23', false],
    ])
    // The pass key holds the work center, from and to: the occurrences it was computed with are
    // the ones every request with that key reads
    expect(callsTo('/internal/v1/work-centers/shift-occurrences:batch').map(c => c.body)).toEqual([
      { workCenterIds: [wc], from: data.range?.from, to: data.range?.to },
    ])
  })

  it("last30Days → step { kind: 'day' }, 30 daily buckets from plant midnight 29 days ago", async () => {
    running()

    const data = await answer('last30Days')

    expect(data.step).toEqual({ kind: 'day' })
    const buckets = seriesOf(data, 'pcs').buckets
    expect(buckets).toHaveLength(30)
    expect(buckets[0]).toMatchObject({
      from: iso(local('00:00', '2026-10-25')),
      to: iso(local('00:00', '2026-10-26')),
    })
    expect(buckets.at(-1)).toMatchObject({ from: iso(local('00:00')), to: iso(local('10:42')) })
  })

  it('last7Days with two 12-hour shifts on weekdays and one 10-hour shift on Saturday → one bucket per occurrence with its real length, labelled with the shift name and date', async () => {
    // 2026-11-17 is a Tuesday; Sunday has no shift
    const at = (time: string, d: number) => local(time, `2026-11-${d}`)
    const calendar: Occurrence[] = [occurrence(at('18:00', 16), at('06:00', 17), 'Night')]
    for (const d of [17, 18, 19, 20]) {
      calendar.push(occurrence(at('06:00', d), at('18:00', d), 'Day'))
      calendar.push(occurrence(at('18:00', d), at('06:00', d + 1), 'Night'))
    }
    calendar.push(occurrence(at('08:00', 21), at('18:00', 21), 'Saturday'))
    calendar.push(occurrence(at('06:00', 23), at('18:00', 23), 'Day'))
    const wc = workCenter({ occurrences: calendar })
    job(wc, at('12:00', 16), null)

    const buckets = seriesOf(await answer('last7Days'), 'pcs').buckets

    const hours = (b: Bucket) => (Date.parse(b.to) - Date.parse(b.from)) / 3_600_000
    // Ruling 57: the job order runs through Saturday's free hours and Sunday, two steps outside
    // the shifts, each labelled with the plant date it starts on
    expect(buckets.map(b => [b.label, hours(b)])).toEqual([
      ['Night 2026-11-16', 6],
      ['Day 2026-11-17', 12],
      ['Night 2026-11-17', 12],
      ['Day 2026-11-18', 12],
      ['Night 2026-11-18', 12],
      ['Day 2026-11-19', 12],
      ['Night 2026-11-19', 12],
      ['Day 2026-11-20', 12],
      ['Night 2026-11-20', 12],
      ['2026-11-21', 2],
      ['Saturday 2026-11-21', 10],
      ['2026-11-21', 36],
      ['Day 2026-11-23', 4.7],
    ])
    const minutes = (b: Bucket) => (Date.parse(b.to) - Date.parse(b.from)) / 60_000
    expect(buckets.map(b => b.plan)).toEqual(buckets.map(b => IDEAL * minutes(b)))
  })

  it('last7Days: two work centers on the same shift occurrence → one bucket holding both; a work center on a Day shift beside Morning ones → buckets of its own, each labelled', async () => {
    const days = ['17', '18', '19', '20', '21', '22', '23']
    const dayShifts = days.map(d =>
      occurrence(local('07:00', `2026-11-${d}`), local('19:00', `2026-11-${d}`), 'Day'),
    )
    for (const setup of [
      { occurrences: morningsOfTheWeek() },
      { occurrences: morningsOfTheWeek() },
      { occurrences: dayShifts },
    ]) {
      job(workCenter(setup), local('22:00', '2026-11-16'), null)
    }

    const buckets = seriesOf(await answer('last7Days'), 'pcs').buckets

    // Ruling 57: the job orders run through the nights. The steps before the first shifts start
    // at the same time with the same label and are one; after each shift, the Morning work
    // centers' step starts at 14:00 and the Day one's at 19:00.
    expect(buckets.map(b => b.label)).toEqual([
      '2026-11-17',
      ...days.flatMap(d => [
        `Morning 2026-11-${d}`,
        `Day 2026-11-${d}`,
        ...(d === '23' ? [] : [`2026-11-${d}`, `2026-11-${d}`]),
      ]),
    ])
    expect(buckets[0]).toMatchObject({
      from: iso(local('00:00', '2026-11-17')),
      to: iso(local('07:00', '2026-11-17')),
      outsideShifts: true,
      plan: 2 * IDEAL * 360 + IDEAL * 420,
    })
    expect(buckets.find(b => b.label === 'Morning 2026-11-22')).toMatchObject({
      from: iso(local('06:00', '2026-11-22')),
      to: iso(local('14:00', '2026-11-22')),
      plan: 2 * IDEAL * 480,
    })
    expect(buckets.find(b => b.label === 'Day 2026-11-22')?.plan).toBe(IDEAL * 720)
  })

  it('[Ruling 57] last7Days → production outside the shift occurrences is in a step of its own, outsideShifts true, labelled with the plant date it starts on; the steps of the work center add up to its totals', async () => {
    const wc = workCenter({ occurrences: morningsOfTheWeek() })
    // 12:00–22:00 on the 20th: two hours in Morning, eight after it; and a job since 06:00 today
    const late = job(wc, local('12:00', '2026-11-20'), local('22:00', '2026-11-20'))
    scrap(late, 90, local('20:00', '2026-11-20'), local('21:00', '2026-11-20'))
    job(wc, local('06:00'), null)

    const pcs = seriesOf(await answer('last7Days'), 'pcs')

    expect(pcs.buckets.find(b => b.from === iso(local('14:00', '2026-11-20')))).toEqual({
      from: iso(local('14:00', '2026-11-20')),
      to: iso(local('06:00', '2026-11-21')),
      label: '2026-11-20',
      outsideShifts: true,
      good: IDEAL * 480 - 90,
      plan: IDEAL * 480,
      scrap: 90,
    })
    expect(pcs.buckets.find(b => b.label === 'Morning 2026-11-20')).toMatchObject({
      outsideShifts: false,
      plan: IDEAL * 120,
    })
    expect(pcs.totals).toMatchObject({ good: IDEAL * (600 + 282) - 90, plan: IDEAL * (600 + 282) })
    expect(sum(pcs.buckets, 'good')).toBe(pcs.totals.good)
    expect(sum(pcs.buckets, 'plan')).toBe(pcs.totals.plan)
    expect(sum(pcs.buckets, 'scrap')).toBe(pcs.totals.scrap)
  })

  it('[Ruling 57] last7Days → a step outside the shifts whose good, plan and scrap are zero in every unit is left out of the plant chart; a step stays when any unit has something in it', async () => {
    // Pieces only inside Morning, metres only inside Day: the nights hold nothing
    const days = ['17', '18', '19', '20', '21', '22']
    const morning = workCenter({ occurrences: morningsOfTheWeek() })
    for (const d of days)
      job(morning, local('06:00', `2026-11-${d}`), local('14:00', `2026-11-${d}`))
    job(morning, local('06:00'), null)
    const dayShifts = [...days, '23'].map(d =>
      occurrence(local('07:00', `2026-11-${d}`), local('19:00', `2026-11-${d}`), 'Day'),
    )
    const metres = workCenter({ occurrences: dayShifts })
    for (const d of days) {
      job(metres, local('07:00', `2026-11-${d}`), local('19:00', `2026-11-${d}`), { uom: 'm' })
    }
    job(metres, local('07:00'), null, { uom: 'm' })

    const data = await answer('last7Days')

    for (const uom of ['pcs', 'm']) {
      const { buckets } = seriesOf(data, uom)
      expect(buckets.map(b => b.label)).toEqual(
        [...days, '23'].flatMap(d => [`Morning 2026-11-${d}`, `Day 2026-11-${d}`]),
      )
      expect(buckets.every(b => b.outsideShifts === false)).toBe(true)
    }
    // A step stays when any unit has something in it: Day steps hold no pieces
    expect(seriesOf(data, 'pcs').buckets.find(b => b.label === 'Day 2026-11-20')).toMatchObject({
      good: 0,
      plan: 0,
      scrap: 0,
    })
  })

  it('[Ruling 57] last7Days → a job order running through the night with no output keeps its step outside the shifts: plan, zero good', async () => {
    const wc = workCenter({ occurrences: morningsOfTheWeek(), counts: 0 })
    job(wc, local('06:00', '2026-11-20'), local('06:00', '2026-11-21'))

    const pcs = seriesOf(await answer('last7Days'), 'pcs')

    expect(pcs.buckets.find(b => b.from === iso(local('14:00', '2026-11-20')))).toMatchObject({
      label: '2026-11-20',
      outsideShifts: true,
      good: 0,
      plan: IDEAL * 960,
      scrap: 0,
    })
  })

  it('[Ruling 57] last7Days → a shift step stays when it is zero in every unit, while a step outside the shifts with nothing in it is left out', async () => {
    // Morning on every day, a job order only on the 20th's Morning and today's
    const wc = workCenter({ occurrences: morningsOfTheWeek() })
    job(wc, local('06:00', '2026-11-20'), local('14:00', '2026-11-20'))
    job(wc, local('06:00'), null)

    const { buckets } = seriesOf(await answer('last7Days'), 'pcs')

    expect(buckets.map(b => [b.label, b.outsideShifts])).toEqual(
      ['17', '18', '19', '20', '21', '22', '23'].map(d => [`Morning 2026-11-${d}`, false]),
    )
    expect(buckets.find(b => b.label === 'Morning 2026-11-18')).toMatchObject({
      good: 0,
      plan: 0,
      scrap: 0,
    })
  })
})

// ── Wire shape and logging ──────────────────────────────────────────────────

describe('GET /monitoring/production: shape and logging', () => {
  it('the answer is { range, step, series, asOf, errors } with a series per unit of { uom, buckets, totals }: no unit-free series and no behind status', async () => {
    running()

    const res = await get('currentShift')

    expect(Object.keys(res.body)).toEqual(['data'])
    expect(Object.keys(res.body.data)).toEqual(['range', 'step', 'series', 'asOf', 'errors'])
    for (const series of res.body.data.series as Series[]) {
      expect(Object.keys(series)).toEqual(['uom', 'buckets', 'totals'])
      expect(typeof series.uom).toBe('string')
      expect(Object.keys(series.totals)).toEqual([
        'good',
        'plan',
        'scrap',
        'planMinutes',
        'planAtEnd',
        'forecastAtEnd',
      ])
      expect(Object.keys(series.buckets[0] ?? {})).toEqual([
        'from',
        'to',
        'label',
        'good',
        'plan',
        'scrap',
      ])
    }
    expect(JSON.stringify(res.body)).not.toMatch(/behind|status/)
  })

  it('one monitoring.read line per request with the endpoint, the range, the number of work centers, the downstream calls, the cache hits and misses and the passes computed', async () => {
    running()
    running()
    const info: MockInstance = vi.spyOn(logger, 'info')

    await get('today')

    const lines = logged(info, 'monitoring.read')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      event: 'monitoring.read',
      endpoint: 'production',
      range: 'today',
      workCenters: 2,
      durationMs: expect.any(Number),
      downstreamCalls: { 'work-center': expect.any(Number), production: expect.any(Number) },
      cacheHits: expect.any(Number),
      cacheMisses: expect.any(Number),
      passes: 2,
      sections: { production: expect.any(Number) },
    })
  })
})

// ── Constraints and boundaries ──────────────────────────────────────────────

describe('GET /monitoring/production: constraints and boundaries', () => {
  it.each([
    ['missing', undefined],
    ['unknown (previousShift)', 'previousShift'],
  ])('range %s → 400', async (_name, range) => {
    const res = await get(range)

    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('error.validation_failed')
  })

  it.each([
    'today',
    'last7Days',
    'last30Days',
  ])('%s → planAtEnd and forecastAtEnd null', async range => {
    const wc = workCenter({ occurrences: morningsOfTheWeek() })
    job(wc, local('06:00'), null)

    const pcs = seriesOf(await answer(range), 'pcs')

    expect(pcs.totals.planAtEnd).toBeNull()
    expect(pcs.totals.forecastAtEnd).toBeNull()
  })

  it('last30Days → a day without a shift, on which no job order runs, has zero plan and zero production', async () => {
    const wc = workCenter()
    job(wc, local('06:00', '2026-11-20'), local('14:00', '2026-11-20'))
    job(wc, local('06:00', '2026-11-22'), local('14:00', '2026-11-22'))

    const buckets = seriesOf(await answer('last30Days'), 'pcs').buckets

    expect(buckets.find(b => b.from === iso(local('00:00', '2026-11-21')))).toMatchObject({
      good: 0,
      plan: 0,
      scrap: 0,
    })
    expect(buckets.find(b => b.from === iso(local('00:00', '2026-11-20')))?.plan).toBe(IDEAL * 480)
  })

  it('a refresh a minute later → every earlier bucket keeps its from and to; only the last one moves', async () => {
    running()
    const first = seriesOf(await answer('currentShift'), 'pcs').buckets

    now(local('10:43:11'))
    const second = seriesOf(await answer('currentShift'), 'pcs').buckets

    const edges = (b: Bucket) => [b.from, b.to]
    expect(second.slice(0, -1).map(edges)).toEqual(first.slice(0, -1).map(edges))
    expect(edges(first.at(-1) as Bucket)).toEqual([iso(local('10:40')), iso(local('10:42'))])
    expect(edges(second.at(-1) as Bucket)).toEqual([iso(local('10:40')), iso(local('10:43'))])
  })
})

// ── Edge cases ──────────────────────────────────────────────────────────────

describe('GET /monitoring/production: edge cases', () => {
  it('[HIGH] scrap with a reason that does not affect OEE → lowers good (Review Focus 3)', async () => {
    const sample = await reason('Sample for the lab', { affectsOee: false })
    const { job: jo } = running()
    scrap(jo, 50, local('08:00'), local('08:10'), sample._id.toHexString())

    const pcs = seriesOf(await answer('currentShift'), 'pcs')

    expect(pcs.totals).toMatchObject({ good: 8460 - 50, scrap: 50 })
  })

  it("[HIGH] a scrap entry for 12:00–14:00 entered at 14:30 → at the next refresh after the pass expires, today's 12–13 and 13–14 buckets' good each drop by half its quantity (Review Focus 3)", async () => {
    now(local('14:30:05'))
    const { job: jo } = running()
    const goodAt = (buckets: Bucket[], hour: string) =>
      buckets.find(b => b.from === iso(local(hour)))?.good
    const before = seriesOf(await answer('today'), 'pcs').buckets

    scrap(jo, 200, local('12:00'), local('14:00'))
    now(local('14:31:05'))
    const after = seriesOf(await answer('today'), 'pcs').buckets

    expect([goodAt(before, '12:00'), goodAt(before, '13:00')]).toEqual([1800, 1800])
    expect([goodAt(after, '12:00'), goodAt(after, '13:00')]).toEqual([1700, 1700])
  })

  it('[HIGH] Morning 06:00–14:00 and Day 07:00–19:00 with currentShift → the span is 06:00–19:00 in steps of 1,950 s; the Day work center adds nothing before 07:00 and the Morning one nothing after 14:00 (Review Focus 4)', async () => {
    // Both job orders started at 05:00, before either shift
    running({ current: MORNING }, local('05:00'))
    running({ current: DAY }, local('05:00'))

    const data = await answer('currentShift')

    expect(data.range).toEqual({
      name: 'currentShift',
      from: iso(local('06:00')),
      to: iso(local('10:42')),
      end: iso(local('19:00')),
    })
    expect(data.step).toEqual({ kind: 'time', seconds: 1950 })
    const pcs = seriesOf(data, 'pcs')
    // 06:00 + 8 × 32.5 min = 10:20, then the partial 10:20–10:42
    expect(pcs.buckets).toHaveLength(9)
    expect(pcs.buckets.slice(0, 3)).toEqual([
      {
        from: iso(local('06:00')),
        to: iso(local('06:32:30')),
        label: null,
        good: 975,
        plan: 975,
        scrap: 0,
      },
      // Morning's 32.5 minutes and Day's 5 minutes from 07:00
      {
        from: iso(local('06:32:30')),
        to: iso(local('07:05')),
        label: null,
        good: 1125,
        plan: 1125,
        scrap: 0,
      },
      {
        from: iso(local('07:05')),
        to: iso(local('07:37:30')),
        label: null,
        good: 1950,
        plan: 1950,
        scrap: 0,
      },
    ])
    // Morning 282 and Day 222 minutes so far; Morning plans to 14:00 (198 min), Day to 19:00 (498)
    expect(pcs.totals).toMatchObject({ good: IDEAL * 504, plan: IDEAL * 504 })
    expect(pcs.totals.planAtEnd).toBe(IDEAL * 504 + IDEAL * 198 + IDEAL * 498)
  })

  it('[HIGH] a work center without a current shift → left out of currentShift (Review Focus 1)', async () => {
    running()
    running({ current: null })

    const pcs = seriesOf(await answer('currentShift'), 'pcs')

    expect(pcs.totals.plan).toBe(IDEAL * 282)
    expect(pcs.totals.planAtEnd).toBe(IDEAL * 282 + IDEAL * 198)
  })

  it('[HIGH] unplanned stops do not lower plan (downtime kept in)', async () => {
    const { wc } = running()
    await unplannedStop(wc, local('08:00'), local('09:00'))
    await unplannedStop(wc, local('10:30'), null)

    const pcs = seriesOf(await answer('currentShift'), 'pcs')

    expect(pcs.totals.plan).toBe(IDEAL * 282)
  })

  it.each([
    ['currentShift', 'currentShift'],
    ['today', 'history'],
    ['last30Days', 'history'],
  ])('[HIGH] range=%s loads its passes in the %s lane (owner, 2026-11-30)', async (range, load) => {
    running()
    const passes = vi.spyOn(passCache, 'getPasses')

    await answer(range)

    const lanes = passes.mock.calls.flatMap(([requests]) =>
      requests.map(r => passCache.passLoadOf(r)),
    )
    expect(lanes.length).toBeGreaterThan(0)
    expect(new Set(lanes)).toEqual(new Set([load]))
  })

  it('[HIGH] the production passes make no unplanned-stop query', async () => {
    const { wc } = running()
    await unplannedStop(wc, local('08:00'), local('09:00'))
    const find = vi.spyOn(UnplannedStop, 'find')
    const aggregate = vi.spyOn(UnplannedStop, 'aggregate')

    await answer('currentShift')
    await answer('today')

    expect(find).not.toHaveBeenCalled()
    expect(aggregate).not.toHaveBeenCalled()
  })

  it('the request makes one telemetry call for every tag, with a counter reading at each bucket edge', async () => {
    const ids = [running().wc, running().wc, running().wc]

    const data = await answer('currentShift')

    const calls = callsTo('/internal/v1/historian/summaries:batch')
    expect(calls).toHaveLength(1)
    const items = calls[0]?.body.items as Array<{
      tagId: string
      produced: Array<{ from: string; to: string }>
    }>
    expect(items.map(i => i.tagId).sort()).toEqual(ids.map(counterOf).sort())
    for (const item of items) {
      for (const bucket of seriesOf(data, 'pcs').buckets) {
        expect(item.produced).toContainEqual({ from: bucket.from, to: bucket.to })
      }
    }
  })

  it('[HIGH] range=currentShift when no active physical work center has a shift running now → 200, range null, step null, series []', async () => {
    running({ current: null })

    const res = await get('currentShift')

    expect(res.status).toBe(200)
    expect(res.body.data).toEqual({ range: null, step: null, series: [], asOf: null, errors: [] })
  })

  it('[HIGH] currentShift asked in the first seconds of the shift (plan to now 0) → forecastAtEnd null, planAtEnd present, no division by zero', async () => {
    now(local('06:00:20'))
    running({}, local('05:50'))

    const pcs = seriesOf(await answer('currentShift'), 'pcs')

    expect(pcs.totals).toEqual({
      good: 0,
      plan: 0,
      scrap: 0,
      planMinutes: 0,
      planAtEnd: IDEAL * 480,
      forecastAtEnd: null,
    })
    // NaN and Infinity also travel as null in JSON: the service itself must give null
    expect(await serviceForecast()).toBeNull()
  })

  it('[HIGH] currentShift with all job time so far inside a planned stop (plan to now 0) → forecastAtEnd null, planAtEnd present', async () => {
    now(local('06:40:10'))
    const changeover = await reason('Changeover')
    const { wc } = running()
    await plannedStop(wc, changeover._id, local('06:00'), null, local('07:00'))

    const pcs = seriesOf(await answer('currentShift'), 'pcs')

    // From 06:40 to 14:00 is 440 minutes, the 20 minutes left of the planned stop taken out
    expect(pcs.totals).toMatchObject({ plan: 0, planAtEnd: IDEAL * 420, forecastAtEnd: null })
    expect(pcs.totals.good).toBeGreaterThan(0)
    expect(await serviceForecast()).toBeNull()
  })

  it('[HIGH] today with a job order left running through a night without any shift and no planned stop covering it → the night buckets carry plan and zero good, the planned time OEE counts', async () => {
    running({ current: null, counts: 0 }, local('18:00', '2026-11-22'))

    const buckets = seriesOf(await answer('today'), 'pcs').buckets

    for (const bucket of buckets.slice(0, 6)) {
      expect(bucket).toMatchObject({ plan: IDEAL * 60, good: 0 })
    }
  })

  it('[HIGH] the passes of one call failing → 503 monitoring.section_unavailable, one warn line, one monitoring.read line', async () => {
    running()
    floor.failing.set('/internal/v1/historian/summaries:batch', 503)
    const warn: MockInstance = vi.spyOn(logger, 'warn')
    const info: MockInstance = vi.spyOn(logger, 'info')

    const res = await get('currentShift')

    expect(res.status).toBe(503)
    expect(res.body.error.code).toBe('monitoring.section_unavailable')
    expect(res.body.error.message).toEqual(expect.any(String))
    expect(res.body.error.message).not.toBe('monitoring.section_unavailable')
    expect(logged(warn, 'monitoring.section_failed')).toHaveLength(1)
    expect(logged(info, 'monitoring.read')).toHaveLength(1)
  })

  it('[Ruling 32] two work centers beside one bound to a speed tag → 200 with the chart over the two, and errors naming the one left out with error.tag_kind_mismatch', async () => {
    // 06:00–10:42 is 282 minutes of each job
    running({ counts: 30 })
    running({ counts: 28 })
    const { wc: broken } = running({ counts: 25 })
    // Telemetry's answer when produced counts are asked of a tag that is not a counter
    floor.tagErrors.set(counterOf(broken), 'historian.counter_only')

    const data = await answer('currentShift')

    expect(seriesOf(data, 'pcs').totals.good).toBe(30 * 282 + 28 * 282)
    expect(seriesOf(data, 'pcs').totals.plan).toBe(2 * IDEAL * 282)
    expect(data.errors).toEqual([
      {
        part: 'production',
        code: 'error.tag_kind_mismatch',
        workCenterIds: [broken],
        message: expect.stringContaining('tag'),
      },
    ])
  })

  it('[Ruling 32] nothing left out → errors is empty', async () => {
    running()

    const data = await answer('today')

    expect(data.errors).toEqual([])
  })

  it('[Ruling 32] production stops answering → still 503 monitoring.section_unavailable, never a chart over part of the plant', async () => {
    running()
    running()
    for (const path of [
      '/internal/v1/job-order-windows:batch',
      '/internal/v1/product-standards/timelines:batch',
      '/internal/v1/job-order-records:batch',
    ]) {
      floor.failing.set(path, 503)
    }

    const res = await get('today')

    expect(res.status).toBe(503)
    expect(res.body.error.code).toBe('monitoring.section_unavailable')
  })

  it('[HIGH] production stops answering in the middle of the 30-day chart, a load in chunks → 503 within one production deadline, and the chunks after the failed one send no calls', async () => {
    const limits = { ...passLoadLimits }
    const deadlines = { ...callDeadlineMs }
    // Short, so a hung call ends in a test's time
    const DEADLINE_MS = 1000
    try {
      // last30Days weighs about 29.4 work center-days a work center: one work center a chunk
      passLoadLimits.workCenterDays = 30
      callDeadlineMs.production = DEADLINE_MS
      for (let i = 0; i < 4; i++) running()
      const load = oeeLoad.loadContexts
      let call = 0
      vi.spyOn(oeeLoad, 'loadContexts').mockImplementation(async (chunk, options) => {
        // Production accepts the second chunk's calls and never answers them
        if (++call === 2) {
          floor.hanging.add('/internal/v1/job-order-windows:batch')
          floor.hanging.add('/internal/v1/work-center-jobs:batch')
        }
        return load(chunk, options)
      })

      const started = performance.now()
      const res = await get('last30Days')
      const tookMs = performance.now() - started

      expect(res.status).toBe(503)
      expect(res.body.error.code).toBe('monitoring.section_unavailable')
      expect(tookMs).toBeGreaterThanOrEqual(DEADLINE_MS - 50)
      expect(tookMs).toBeLessThan(2 * DEADLINE_MS)
      expect(callsTo('/internal/v1/job-order-windows:batch')).toHaveLength(2)
      expect(callsTo('/internal/v1/work-center-jobs:batch')).toHaveLength(2)
    } finally {
      Object.assign(passLoadLimits, limits)
      Object.assign(callDeadlineMs, deadlines)
    }
  })

  it('[HIGH] production stops answering the 30-day chart while its other read waits for room → 503 within one production deadline, and the waiting read sends no load', async () => {
    const limits = { ...passLoadLimits }
    const deadlines = { ...callDeadlineMs }
    const DEADLINE_MS = 1000
    try {
      // The kept days and the day running are read side by side, and do not fit the bound together
      passLoadLimits.workCenterDays = 30
      callDeadlineMs.production = DEADLINE_MS
      for (let i = 0; i < 4; i++) running()
      // Production accepts every call and never answers
      floor.hanging.add('/internal/v1/job-order-windows:batch')
      floor.hanging.add('/internal/v1/work-center-jobs:batch')
      const loads = vi.spyOn(oeeLoad, 'loadContexts')

      const started = performance.now()
      const res = await get('last30Days')
      const tookMs = performance.now() - started
      // What a load let through after the answer would send its calls now
      await new Promise(resolve => setTimeout(resolve, 300))

      expect(res.status).toBe(503)
      expect(res.body.error.code).toBe('monitoring.section_unavailable')
      expect(tookMs).toBeLessThan(2 * DEADLINE_MS)
      expect(loads).toHaveBeenCalledOnce()
      expect(callsTo('/internal/v1/job-order-windows:batch')).toHaveLength(1)
    } finally {
      Object.assign(passLoadLimits, limits)
      Object.assign(callDeadlineMs, deadlines)
    }
  })

  it('the work center ids failing → 503 monitoring.section_unavailable', async () => {
    running()
    floor.failing.set('/internal/v1/work-centers/active-physical', 503)

    const res = await get('today')

    expect(res.status).toBe(503)
    expect(res.body.error.code).toBe('monitoring.section_unavailable')
  })

  it('a TypeError thrown while building the chart → one error.unexpected line at error level with its stack; the answer is unchanged: 503 monitoring.section_unavailable', async () => {
    running()
    vi.spyOn(workCenterClient, 'getActivePhysicalIds').mockRejectedValue(
      new TypeError('ids is not iterable'),
    )
    const warn: MockInstance = vi.spyOn(logger, 'warn')
    const error: MockInstance = vi.spyOn(logger, 'error')

    const res = await get('today')

    expect(res.status).toBe(503)
    expect(res.body.error.code).toBe('monitoring.section_unavailable')
    expect(logged(error, 'error.unexpected')).toEqual([
      expect.objectContaining({
        endpoint: 'production',
        section: 'production',
        range: 'today',
        error: 'ids is not iterable',
        stack: expect.stringContaining('TypeError: ids is not iterable'),
      }),
    ])
    expect(logged(warn, 'monitoring.section_failed')).toEqual([])
  })
})

// ── Closed periods kept (closed-period figures spec) ────────────────────────

describe('GET /monitoring/production: closed periods kept', () => {
  const adjust = (jobOrderId: string, amount: number, time: Date) => {
    const records = floor.records.get(jobOrderId) ?? { scrap: [], adjustments: [] }
    records.adjustments.push({ _id: oid(), jobOrderId, amount, time: iso(time) })
    floor.records.set(jobOrderId, records)
  }

  // Three days on two work centers: Morning and Evening shifts with time between them, a job running
  // outside the shifts, one across midnight with scrap across it, one running since yesterday, and
  // adjustments on the plant midnight, a shift's end and a shift's start
  function history(): string[] {
    const occurrences = ['21', '22', '23'].flatMap(d => [
      occurrence(local('06:00', `2026-11-${d}`), local('14:00', `2026-11-${d}`), 'Morning'),
      occurrence(local('16:00', `2026-11-${d}`), local('23:00', `2026-11-${d}`), 'Evening'),
    ])
    const wc = workCenter({ occurrences })
    const a = job(wc, local('05:00', '2026-11-21'), local('15:00', '2026-11-21'))
    const b = job(wc, local('20:00', '2026-11-21'), local('03:00', '2026-11-22'))
    const c = job(wc, local('06:00', '2026-11-22'), null)
    scrap(b, 12, local('23:30', '2026-11-21'), local('00:30', '2026-11-22'))
    adjust(b, 7, local('00:00', '2026-11-22'))
    adjust(a, 5, local('14:00', '2026-11-21'))
    adjust(c, 3, local('06:00', '2026-11-23'))
    const other = workCenter({ occurrences })
    job(other, local('06:00', '2026-11-22'), local('12:00', '2026-11-22'))
    return [wc, other]
  }

  // The chart as it was computed before pieces: one pass per work center over the whole range
  async function whole(range: 'last30Days' | 'last7Days', ids: string[]) {
    const r = resolveRange(range, new Date(), null) as MonitoringRange
    const occurrences = range === 'last7Days' ? await getShiftOccurrences(ids, r.from, r.to) : {}
    const requests: PassRequest[] = ids.map(id => ({
      workCenterId: id,
      from: r.from,
      to: r.to,
      end: r.end,
      step: range === 'last30Days' ? 'day' : 'shift',
      variant: 'production',
      shiftOccurrences: occurrences[id] ?? [],
    }))
    const outcomes = await passCache.getPasses(requests, ['summary', 'buckets'])
    const totals = { good: 0, plan: 0, scrap: 0 }
    const buckets = new Map<string, { good: number; plan: number; scrap: number }>()
    for (const request of requests) {
      const outcome = outcomes.get(request)
      if (!outcome?.ok) throw new Error('whole pass failed')
      const pcs = outcome.parts.summary?.production.byUom.pcs
      if (pcs) for (const f of ['good', 'plan', 'scrap'] as const) totals[f] += pcs[f]
      for (const b of outcome.parts.buckets ?? []) {
        const f = b.production.byUom.pcs
        if (!f) continue
        const key = `${b.from}|${b.label}`
        const known = buckets.get(key) ?? { good: 0, plan: 0, scrap: 0 }
        for (const field of ['good', 'plan', 'scrap'] as const) known[field] += f[field]
        buckets.set(key, known)
      }
    }
    return { totals, buckets }
  }

  async function expectSameAsWhole(range: 'last30Days' | 'last7Days', ids: string[]) {
    const pcs = seriesOf(await answer(range), 'pcs')
    await redisClient.flushall()
    const expected = await whole(range, ids)
    for (const field of ['good', 'plan', 'scrap'] as const) {
      expect(pcs.totals[field]).toBeCloseTo(expected.totals[field], 9)
    }
    for (const b of pcs.buckets) {
      const want = expected.buckets.get(`${b.from}|${b.label}`) ?? { good: 0, plan: 0, scrap: 0 }
      expect([b.good, b.plan, b.scrap].map(v => Math.round(v * 1e9))).toEqual(
        [want.good, want.plan, want.scrap].map(v => Math.round(v * 1e9)),
      )
    }
  }

  // The work center-days a request loads, over every load it makes
  function loaded() {
    const loads = vi.spyOn(oeeLoad, 'loadContexts')
    return () =>
      loads.mock.calls
        .flatMap(([requests]) => requests)
        .reduce((days, r) => days + oeeLoad.workCenterDaysOf(r), 0)
  }

  it('[HIGH] the 30-day chart built from kept days equals the chart computed whole', async () => {
    await expectSameAsWhole('last30Days', history())
  })

  it('[HIGH] the 7-day chart built from kept shifts and the time between them equals the chart computed whole, production outside shifts in the totals', async () => {
    await expectSameAsWhole('last7Days', history())
  })

  it('[HIGH] once Redis forgot them, a 30-day chart computes only the day running', async () => {
    const ids = history()
    await answer('last30Days')
    await redisClient.flushall()
    const days = loaded()
    await answer('last30Days')
    // 00:00 to 10:42 of today, for each work center
    expect(days()).toBeCloseTo(ids.length * (10.7 / 24), 2)
  })

  it('[HIGH] once Redis forgot them, a 7-day chart computes only the piece holding now', async () => {
    const ids = history()
    await answer('last7Days')
    await redisClient.flushall()
    const days = loaded()
    await answer('last7Days')
    // The Morning shift from 06:00 to 10:42, for each work center
    expect(days()).toBeCloseTo(ids.length * (4.7 / 24), 2)
  })

  // last30Days weighs about 29.4 work center-days a work center, last7Days 7
  it.each([
    ['last30Days', 30],
    ['last7Days', 5],
  ] as const)('[HIGH] %s heavier than the load bound is read in batches none heavier than the bound, a kept one and one of the others at a time, and equals the chart read at once', async (range, bound) => {
    history()
    const once = await answer(range)
    await redisClient.flushall()
    await dropAllKept('test')

    const limits = { ...passLoadLimits }
    const getPasses = passCache.getPasses
    const weights: number[] = []
    let open = 0
    let mostOpen = 0
    const passes = vi.spyOn(passCache, 'getPasses').mockImplementation(async (requests, parts) => {
      weights.push(requests.reduce((days, r) => days + oeeLoad.workCenterDaysOf(r), 0))
      mostOpen = Math.max(mostOpen, ++open)
      try {
        return await getPasses(requests, parts)
      } finally {
        open -= 1
      }
    })
    try {
      passLoadLimits.workCenterDays = bound
      const batched = await answer(range)

      expect(batched).toEqual(once)
      expect(passes.mock.calls.length).toBeGreaterThan(1)
      expect(Math.max(...weights)).toBeLessThanOrEqual(bound)
      expect(mostOpen).toBeLessThanOrEqual(2)
    } finally {
      Object.assign(passLoadLimits, limits)
    }
  })

  it('a kept day is kept until it leaves the 30 days, a kept shift until it leaves the 7', async () => {
    history()
    await answer('last30Days')
    await answer('last7Days')
    const day = await KeptPass.findOne({
      key: { $regex: `:day:${iso(local('00:00', '2026-11-21'))}` },
    })
    expect(day?.expiresAt).toEqual(local('00:00', '2026-12-21'))
    const shift = await KeptPass.findOne({
      key: { $regex: `:shift:${iso(local('06:00', '2026-11-21'))}` },
    })
    expect(shift?.expiresAt).toEqual(local('00:00', '2026-11-28'))
  })
})

// ── Scope and permission ────────────────────────────────────────────────────

describe('GET /monitoring/production: scope and permission', () => {
  it('[CRITICAL] a user with readPlantMetrics and workCenterIds: [] → the whole plant: every active physical work center', async () => {
    const ids = [running().wc, running().wc, running().wc]

    const data = await answer('currentShift', caller({ workCenterIds: [] }))

    expect(seriesOf(data, 'pcs').totals.plan).toBe(3 * IDEAL * 282)
    const asked = callsTo('/internal/v1/job-order-windows:batch').flatMap(c =>
      (c.body.items as Array<{ workCenterId: string }>).map(i => i.workCenterId),
    )
    expect(asked.sort()).toEqual([...ids].sort())
  })

  it('[CRITICAL] a user with every section permission and every work center but without readPlantMetrics → 403 auth.insufficient_permissions', async () => {
    const ids = [running().wc, running().wc]
    const permissions = PRIVILEGES.map(p => p.code).filter(code => code !== 'readPlantMetrics')

    const res = await get('currentShift', caller({ permissions, workCenterIds: ids }))

    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('auth.insufficient_permissions')
    expect(floor.calls).toEqual([])
  })

  it('[CRITICAL] the system admin, whose role holds every PRIVILEGES code → 200', async () => {
    running()

    const res = await get('currentShift', caller({ permissions: PRIVILEGES.map(p => p.code) }))

    expect(res.status).toBe(200)
  })

  it('[CRITICAL] virtual and archived work centers → left out of every series and bucket, never read', async () => {
    running()
    const line = virtualWorkCenter()
    const { wc: archived } = running({ snapshot: { status: 'archived' } })

    const data = await answer('currentShift')

    expect(seriesOf(data, 'pcs').totals.plan).toBe(IDEAL * 282)
    expect(JSON.stringify(floor.calls)).not.toContain(archived)
    expect(JSON.stringify(floor.calls)).not.toContain(line)
  })
})
