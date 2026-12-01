import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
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

// The passes, snapshots, shifts and user names are cached on a real Redis, started before
// performance builds its clients. The plant is in Istanbul (UTC+3); 06:00 local is 03:00Z.
const { redis } = await vi.hoisted(async () => {
  const { startRedisTestContainer } = await import('@mes/testing')
  const redis = await startRedisTestContainer()
  process.env.REDIS_URL = redis.url
  return { redis }
})

import express, { type RequestHandler } from 'express'
import { Types } from 'mongoose'
import request from 'supertest'
import { SYSTEM_IDENTITY } from '../../constants/identity.js'
import { initI18n } from '../../core/loaders/i18n.js'
import { errorHandler } from '../../core/middleware/error-handler.js'
import { callDeadlineMs } from '../../lib/internal-api/deadlines.js'
import { forgetCurrentShifts } from '../../lib/internal-api/shift.client.js'
import { logger } from '../../lib/logger.js'
import { closeRedis, initRedis, redisClient } from '../../lib/redis.js'
import { withRequestMetrics } from '../../lib/request-metrics.js'
import {
  counterOf,
  type Floor,
  IDEAL_PER_MINUTE,
  occurrence,
  oid,
  type RawRunning,
  rawJob,
  stubFloor,
} from '../oee/_test-floor.js'
import * as oeeCompute from '../oee/oee.compute.js'
import * as oeeLoad from '../oee/oee.load.js'
import oeeRoutes from '../oee/oee.routes.js'
import { getSeries } from '../oee/oee.series.js'
import { calculate } from '../oee/oee.service.js'
import * as passCache from '../oee/pass.cache.js'
import { PlannedStop } from '../planned-stop/planned-stop.model.js'
import { bootstrapSystemReasons } from '../reason/reason.bootstrap.js'
import { Reason } from '../reason/reason.model.js'
import { UnplannedStop } from '../unplanned-stop/unplanned-stop.model.js'
import * as stopsRepository from './stops.repository.js'
import monitoringRoutes from './work-centers.routes.js'
import { paceOf } from './work-centers.service.js'

// ── Time and the floor ──────────────────────────────────────────────────────

// A plant-local time on 2026-11-23, or on the given day: 'HH:MM' or 'HH:MM:SS'
const local = (time: string, day = '2026-11-23') =>
  new Date(`${day}T${time.length === 5 ? `${time}:00` : time}.000+03:00`)
const iso = (d: Date) => d.toISOString()
const now = (at: Date) => vi.setSystemTime(at)

const MORNING_ID = oid()
const DAY_ID = oid()
const NIGHT_ID = oid()
const MORNING = occurrence(local('06:00'), local('14:00'), 'Morning', MORNING_ID)
const NIGHT = occurrence(local('22:00', '2026-11-22'), local('06:00'), 'Night', NIGHT_ID)

const ALL_SECTIONS = 'state,shift,job,production,stops,operators,oee,oeePrevious,timeline,signal'
const PERIOD_SECTIONS = ['shift', 'production', 'oee', 'oeePrevious', 'timeline']

let floor: Floor
let seq = 0
const actor = new Types.ObjectId()

const runTagOf = (workCenterId: string) => `run-${workCenterId}`

type Setup = {
  // The current shift; Morning 06:00–14:00 when not given
  shift?: ReturnType<typeof occurrence> | null
  previous?: ReturnType<typeof occurrence> | null
  // The running job order's start; 06:00 when not given, none when null
  jobStart?: Date | null
  running?: Partial<RawRunning>
  lastEndedAt?: Date
  operators?: Array<{ operatorId: string; checkedInAt: Date }>
  snapshot?: Record<string, unknown>
}

// A count-based physical work center, its counter and run-mode tags bound
function workCenter(setup: Setup = {}): string {
  const id = oid()
  const code = `WC-${String(++seq).padStart(3, '0')}`
  const jobStart = setup.jobStart === undefined ? local('06:00') : setup.jobStart
  const job = jobStart ? rawJob(id, jobStart, null) : null
  floor.workCenters.set(id, {
    snapshot: {
      _id: id,
      code,
      name: `Line ${code}`,
      type: 'physical',
      productivityMode: 'count_based',
      status: 'active',
      tagBindings: {
        productionCounterTagId: counterOf(id),
        runModeTagId: runTagOf(id),
        speedTagId: null,
      },
      ...setup.snapshot,
    },
    jobs: job ? [job] : [],
    shifts: {
      current: setup.shift === undefined ? MORNING : setup.shift,
      previous: setup.previous ?? null,
    },
    running: job
      ? {
          jobOrderId: job._id,
          code: `JO-${seq}`,
          productId: job.productId,
          productCode: 'P-1002',
          productName: 'Cap 38 mm blue',
          uom: 'pcs',
          targetQuantity: 20000,
          plannedStartAt: null,
          dueAt: null,
          startTime: job.startTime,
          ...setup.running,
        }
      : null,
    lastEndedAt: setup.lastEndedAt ? iso(setup.lastEndedAt) : null,
    operators: (setup.operators ?? []).map(o => ({
      operatorId: o.operatorId,
      checkedInAt: iso(o.checkedInAt),
    })),
  })
  return id
}

const virtualWorkCenter = (): string => {
  const id = oid()
  floor.workCenters.set(id, {
    snapshot: { _id: id, code: `V-${++seq}`, name: 'Line', type: 'virtual', status: 'active' },
    jobs: [],
  })
  return id
}

const jobOf = (workCenterId: string) => floor.workCenters.get(workCenterId)?.jobs[0]?._id as string

const reason = (name: string, extra: Record<string, unknown> = {}) =>
  Reason.create({
    code: `R-${++seq}`,
    name,
    usages: ['unplanned_stop', 'planned_stop', 'scrap'],
    createdBy: actor,
    ...extra,
  })

const unplannedStop = (
  workCenterId: string,
  startAt: Date,
  endAt: Date | null,
  reasonId: Types.ObjectId | null = null,
) =>
  UnplannedStop.create({
    workCenterId: new Types.ObjectId(workCenterId),
    reasonId,
    source: 'run_mode',
    startAt,
    endAt,
    createdBy: null,
  })

const plannedStop = (
  workCenterId: string,
  reasonId: Types.ObjectId,
  startAt: Date,
  endAt: Date | null,
  plannedEndAt: Date,
) =>
  PlannedStop.create({
    workCenterId: new Types.ObjectId(workCenterId),
    reasonId,
    plannedOwnerId: actor,
    source: 'scheduled',
    startMode: 'automatic',
    status: endAt ? 'closed' : 'active',
    plannedStartAt: startAt,
    plannedEndAt,
    actualStartAt: startAt,
    actualEndAt: endAt,
  })

// ── The caller and the request ──────────────────────────────────────────────

type Caller = { id: string; roles: string[]; permissions: string[]; workCenterIds?: string[] }

const caller = (over: Partial<Caller> = {}): Caller => ({
  id: oid(),
  roles: [],
  permissions: ['*'],
  workCenterIds: [],
  ...over,
})

let i18n: RequestHandler

function appFor(user: Caller) {
  const app = express()
  app.use(i18n)
  app.use((req, _res, next) => {
    req.user = user
    next()
  })
  app.use(monitoringRoutes)
  app.use(errorHandler)
  return app
}

const get = (user: Caller, query: Record<string, string> = {}, language = 'en') => {
  const qs = new URLSearchParams(query).toString()
  return request(appFor(user))
    .get(`/monitoring/work-centers${qs ? `?${qs}` : ''}`)
    .set('accept-language', language)
}

type Row = Record<string, unknown> & {
  workCenterId: string
  errors: Array<{ section: string; code: string; message: string }>
}

const rowOf = (body: { data: Row[] }, id: string) =>
  body.data.find(r => r.workCenterId === id) as Row

const callsTo = (path: string) => floor.calls.filter(c => c.path === path)

const logged = (spy: MockInstance, event: string) =>
  spy.mock.calls
    .map(c => c[1] as Record<string, unknown> | undefined)
    .filter(fields => fields?.event === event)

const LOCALES = resolve(fileURLToPath(import.meta.url), '../../../../locales')
const translation = (lng: string) =>
  JSON.parse(readFileSync(resolve(LOCALES, lng, 'translation.json'), 'utf8')) as Record<
    string,
    Record<string, string>
  >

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
  floor = stubFloor()
  seq = 0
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

// ── Scope and defaults ──────────────────────────────────────────────────────

describe('GET /monitoring/work-centers: scope and defaults', () => {
  it('no include → each entry has workCenterId, code, name, state, job and errors; no other section key is present', async () => {
    const wc = workCenter()

    const res = await get(caller({ workCenterIds: [wc] }))

    expect(res.status).toBe(200)
    expect(res.body.data).toHaveLength(1)
    expect(Object.keys(res.body.data[0]).sort()).toEqual([
      'code',
      'errors',
      'job',
      'name',
      'state',
      'workCenterId',
    ])
    expect(res.body.data[0]).toMatchObject({
      workCenterId: wc,
      code: 'WC-001',
      name: 'Line WC-001',
    })
  })

  it('no workCenterIds → every physical work center the caller can see, in their order', async () => {
    const [a, b] = [workCenter(), workCenter()]
    const line = virtualWorkCenter()
    const hidden = workCenter()

    const res = await get(caller({ workCenterIds: [b, line, a] }))

    expect(res.body.data.map((r: Row) => r.workCenterId)).toEqual([b, a])
    expect(res.body.data.map((r: Row) => r.workCenterId)).not.toContain(hidden)
  })

  it('no workCenterIds for the system identity → every active physical work center', async () => {
    const [a, b] = [workCenter(), workCenter()]
    virtualWorkCenter()
    const archived = workCenter({ snapshot: { status: 'archived' } })

    const res = await get(caller({ id: SYSTEM_IDENTITY, workCenterIds: [] }))

    expect(res.body.data.map((r: Row) => r.workCenterId).sort()).toEqual([a, b].sort())
    expect(res.body.data.map((r: Row) => r.workCenterId)).not.toContain(archived)
  })

  it('[Ruling 56] no workCenterIds, an archived work center among the caller workCenterIds → left out of the answer', async () => {
    const [a, b] = [workCenter(), workCenter()]
    const archived = workCenter({ snapshot: { status: 'archived' } })

    const res = await get(caller({ workCenterIds: [b, archived, a] }), { include: ALL_SECTIONS })

    expect(res.status).toBe(200)
    expect(res.body.data.map((r: Row) => r.workCenterId)).toEqual([b, a])
  })

  it('[Ruling 56] an archived work center the caller can see, asked explicitly → left out of the answer', async () => {
    const wc = workCenter()
    const archived = workCenter({ snapshot: { status: 'archived' } })

    const res = await get(caller({ workCenterIds: [wc, archived] }), {
      workCenterIds: `${archived},${wc}`,
      include: ALL_SECTIONS,
    })

    expect(res.status).toBe(200)
    expect(res.body.data.map((r: Row) => r.workCenterId)).toEqual([wc])
  })

  it('[Ruling 56] workCenterIds with only an archived id → 200 with data: []', async () => {
    const archived = workCenter({ snapshot: { status: 'archived' } })

    const res = await get(caller({ workCenterIds: [archived] }), { include: ALL_SECTIONS })

    expect(res.body.data).toEqual([])
    expect(res.body.meta.shifts).toEqual([])
  })

  it('a caller who sees no work center → 200 with data: [] and nothing read', async () => {
    workCenter()

    const res = await get(caller({ workCenterIds: [] }), { include: ALL_SECTIONS })

    expect(res.status).toBe(200)
    expect(res.body.data).toEqual([])
    expect(floor.calls).toEqual([])
  })

  it('400 visible work centers → 400 answered (no cap), the batches split in chunks of 200', async () => {
    const ids = Array.from({ length: 400 }, () => workCenter())

    const res = await get(caller({ workCenterIds: ids }))

    expect(res.status).toBe(200)
    expect(res.body.data).toHaveLength(400)
    expect(res.body.data.map((r: Row) => r.workCenterId)).toEqual(ids)
    expect(
      res.body.data.every((r: Row) => (r.state as { value: string }).value === 'running'),
    ).toBe(true)
    expect(callsTo('/internal/v1/work-centers:batch')).toHaveLength(2)
    expect(callsTo('/internal/v1/work-center-jobs:batch')).toHaveLength(2)
  })

  it('duplicate ids → each answered once', async () => {
    const [a, b] = [workCenter(), workCenter()]

    const res = await get(caller({ workCenterIds: [a, b] }), { workCenterIds: `${a},${b},${a}` })

    expect(res.body.data.map((r: Row) => r.workCenterId)).toEqual([a, b])
  })

  it('there is no sort, state filter or limit parameter: the client orders and keeps the first 8', async () => {
    const [a, b, c] = [workCenter(), workCenter({ jobStart: null }), workCenter()]

    const res = await get(caller({ workCenterIds: [a, b, c] }), {
      workCenterIds: `${c},${a},${b}`,
      sort: 'code',
      state: 'idle',
      limit: '1',
    })

    expect(res.status).toBe(200)
    expect(res.body.data.map((r: Row) => r.workCenterId)).toEqual([c, a, b])
  })

  it.each([
    ['a malformed id', { workCenterIds: 'not-an-id' }],
    ['an empty id list', { workCenterIds: '' }],
    ['an unknown section', { include: 'state,speedometer' }],
    ['an empty section list', { include: '' }],
  ])('%s → 400', async (_name, query) => {
    const res = await get(caller(), query)

    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('error.validation_failed')
  })

  it('[CRITICAL] an id outside the caller workCenterIds, even asked explicitly → left out of the answer, never read', async () => {
    const [mine, theirs] = [workCenter(), workCenter()]

    const res = await get(caller({ workCenterIds: [mine] }), {
      workCenterIds: `${mine},${theirs}`,
      include: ALL_SECTIONS,
    })

    expect(res.body.data.map((r: Row) => r.workCenterId)).toEqual([mine])
    expect(JSON.stringify(floor.calls)).not.toContain(theirs)
  })

  it('[CRITICAL] a virtual work center id, even visible and asked explicitly → left out of the answer', async () => {
    const wc = workCenter()
    const line = virtualWorkCenter()

    const res = await get(caller({ workCenterIds: [wc, line] }), {
      workCenterIds: `${line},${wc}`,
      include: ALL_SECTIONS,
    })

    expect(res.body.data.map((r: Row) => r.workCenterId)).toEqual([wc])
  })

  it('workCenterIds with only virtual ids → 200 with data: []', async () => {
    const line = virtualWorkCenter()

    const res = await get(caller({ workCenterIds: [line] }), { include: ALL_SECTIONS })

    expect(res.body.data).toEqual([])
    expect(res.body.meta.shifts).toEqual([])
  })

  it('[CRITICAL] readPlantMetrics does not widen this endpoint: a caller holding it still gets only their own workCenterIds', async () => {
    const [mine] = [workCenter(), workCenter(), workCenter()]

    const res = await get(
      caller({ permissions: ['readPlantMetrics', 'readJobOrders'], workCenterIds: [mine] }),
      { include: 'job' },
    )

    expect(res.body.data.map((r: Row) => r.workCenterId)).toEqual([mine])
  })
})

// ── Sections ────────────────────────────────────────────────────────────────

describe('GET /monitoring/work-centers: sections', () => {
  it('state → { value, since, asOf }, derived as deriveState says', async () => {
    const changeover = await reason('Changeover')
    const planned = workCenter()
    await plannedStop(planned, changeover._id, local('09:00'), null, local('09:30'))
    const unplanned = workCenter()
    await unplannedStop(unplanned, local('10:20'), null)
    const running = workCenter()
    await unplannedStop(running, local('08:00'), local('08:12'))
    const idle = workCenter({ jobStart: null, lastEndedAt: local('09:54') })
    const never = workCenter({ jobStart: null })
    const asOf = iso(local('10:42:11'))

    const res = await get(caller({ workCenterIds: [planned, unplanned, running, idle, never] }), {
      include: 'state',
    })

    expect(res.body.data.map((r: Row) => r.state)).toEqual([
      { value: 'planned_stop', since: iso(local('09:00')), asOf },
      { value: 'unplanned_stop', since: iso(local('10:20')), asOf },
      { value: 'running', since: iso(local('08:12')), asOf },
      { value: 'idle', since: iso(local('09:54')), asOf },
      { value: 'idle', since: null, asOf },
    ])
    expect(res.body.data.every((r: Row) => r.errors.length === 0)).toBe(true)
  })

  it('shift → { shiftId, name, startedAt, endsAt } of the current shift', async () => {
    const wc = workCenter()

    const res = await get(caller({ workCenterIds: [wc] }), { include: 'shift' })

    expect(rowOf(res.body, wc).shift).toEqual({
      shiftId: MORNING_ID,
      name: 'Morning',
      startedAt: iso(local('06:00')),
      endsAt: iso(local('14:00')),
    })
  })

  it('job → the running job order with its product code, name and unit, plannedStartAt, dueAt, startTime and targetQuantity; null with no error entry when none runs', async () => {
    const wc = workCenter({
      jobStart: local('07:10'),
      running: {
        code: 'JO-1043',
        plannedStartAt: iso(local('07:00')),
        dueAt: iso(local('18:00')),
      },
    })
    const idle = workCenter({ jobStart: null })

    const res = await get(caller({ workCenterIds: [wc, idle] }), { include: 'job' })

    const running = floor.workCenters.get(wc)?.running as RawRunning
    expect(rowOf(res.body, wc).job).toEqual({
      jobOrderId: running.jobOrderId,
      code: 'JO-1043',
      productId: running.productId,
      productCode: 'P-1002',
      productName: 'Cap 38 mm blue',
      uom: 'pcs',
      targetQuantity: 20000,
      plannedStartAt: iso(local('07:00')),
      dueAt: iso(local('18:00')),
      startTime: iso(local('07:10')),
    })
    expect(rowOf(res.body, idle)).toMatchObject({ job: null, errors: [] })
  })

  it('production → good = produced − scrap + adjustments with all scrap whatever its reason, expected from the standard and the planned seconds, jobProduced since the job started', async () => {
    // The job started at 05:30, before the shift; 37 counts a minute; asked at 08:50:10
    now(local('08:50:10'))
    const wc = workCenter({ jobStart: local('05:30') })
    floor.countsPerMinute.set(counterOf(wc), 37)
    const changeover = await reason('Changeover')
    const notOee = await reason('Sample for the lab', { affectsOee: false })
    await plannedStop(wc, changeover._id, local('07:00'), local('07:20'), local('07:20'))
    // Unplanned downtime stays in the plan
    await unplannedStop(wc, local('08:00'), local('08:10'))
    const job = jobOf(wc)
    floor.records.set(job, {
      scrap: [
        {
          jobOrderId: job,
          amount: 100,
          reasonId: null,
          startTime: iso(local('07:30')),
          endTime: iso(local('07:40')),
        },
        {
          jobOrderId: job,
          amount: 20,
          reasonId: notOee._id.toHexString(),
          startTime: iso(local('08:20')),
          endTime: iso(local('08:30')),
        },
      ],
      adjustments: [{ jobOrderId: job, amount: -20, time: iso(local('08:40')) }],
    })

    const res = await get(caller({ workCenterIds: [wc] }), { include: 'production' })

    // 06:00–08:50 is 170 minutes of the job inside the shift, 150 of them outside the planned stop
    expect(rowOf(res.body, wc).production).toEqual({
      produced: 37 * 170,
      good: 6150,
      scrap: 120,
      adjustments: -20,
      expected: IDEAL_PER_MINUTE * 150,
      plannedSeconds: 150 * 60,
      jobProduced: 37 * 200,
      pace: null,
      speed: null,
      asOf: iso(local('08:50')),
    })
    expect(37 * 170).toBe(6290)
    expect(rowOf(res.body, wc).errors).toEqual([])
  })

  it('production.expected does not use the job order targetQuantity', async () => {
    now(local('08:00'))
    const small = workCenter({ running: { targetQuantity: 10 } })
    const large = workCenter({ running: { targetQuantity: 1_000_000 } })

    const res = await get(caller({ workCenterIds: [small, large] }), { include: 'production' })

    const expected = IDEAL_PER_MINUTE * 120
    expect(rowOf(res.body, small).production).toMatchObject({ expected, plannedSeconds: 7200 })
    expect(rowOf(res.body, large).production).toMatchObject({ expected, plannedSeconds: 7200 })
  })

  it('production.expected is summed over the standards valid in the shift', async () => {
    now(local('10:00'))
    const wc = workCenter()
    floor.standards.set(jobOf(wc), [
      { validFrom: '2025-01-01T00:00:00.000Z', idealOutputPerMinute: 30 },
      { validFrom: iso(local('08:00')), idealOutputPerMinute: 60 },
    ])

    const res = await get(caller({ workCenterIds: [wc] }), { include: 'production' })

    expect(rowOf(res.body, wc).production).toMatchObject({
      expected: 30 * 120 + 60 * 120,
      plannedSeconds: 240 * 60,
    })
  })

  it('production.speed → { value, occurredAt, unit } for a speed-measured work center, otherwise null', async () => {
    const speed = workCenter({
      snapshot: {
        productivityMode: 'speed_based',
        tagBindings: { speedTagId: 'speed-tag', runModeTagId: 'run-tag' },
      },
    })
    floor.speeds.set('speed-tag', {
      value: 310,
      occurredAt: iso(local('10:41:58')),
      unit: 'm/min',
    })
    const counted = workCenter()

    const res = await get(caller({ workCenterIds: [speed, counted] }), { include: 'production' })

    expect((rowOf(res.body, speed).production as Record<string, unknown>).speed).toEqual({
      value: 310,
      occurredAt: iso(local('10:41:58')),
      unit: 'm/min',
    })
    expect((rowOf(res.body, counted).production as Record<string, unknown>).speed).toBeNull()
  })

  it('production.speed carries unit null when the answer has no unit', async () => {
    const speed = workCenter({
      snapshot: {
        productivityMode: 'speed_based',
        tagBindings: { speedTagId: 'speed-tag', runModeTagId: 'run-tag' },
      },
    })
    floor.speeds.set('speed-tag', { value: 310, occurredAt: iso(local('10:41:58')) })

    const res = await get(caller({ workCenterIds: [speed] }), { include: 'production' })

    const answered = (rowOf(res.body, speed).production as Record<string, unknown>).speed
    expect(answered).toEqual({ value: 310, occurredAt: iso(local('10:41:58')), unit: null })
    expect(answered).toHaveProperty('unit', null)
  })

  it('production.asOf and oee.asOf = the pass to, now floored to 30 s (07:42:11 → 07:42:00)', async () => {
    now(local('07:42:11'))
    const wc = workCenter()

    const res = await get(caller({ workCenterIds: [wc] }), { include: 'production,oee' })

    const row = rowOf(res.body, wc) as Record<string, { asOf: string }>
    expect(row.production?.asOf).toBe(iso(local('07:42')))
    expect(row.oee?.asOf).toBe(iso(local('07:42')))
    expect(res.body.meta.serverTime).toBe(iso(local('07:42:11')))
  })

  it('stops → { unplanned, planned } with the shapes of findMonitoringStops, both with reasonName', async () => {
    const jam = await reason('Material jam')
    const changeover = await reason('Changeover')
    const stopped = workCenter()
    const unplanned = await unplannedStop(stopped, local('07:28'), null, jam._id)
    const paused = workCenter()
    const planned = await plannedStop(paused, changeover._id, local('09:00'), null, local('09:30'))

    const res = await get(caller({ workCenterIds: [stopped, paused] }), { include: 'stops' })

    expect(rowOf(res.body, stopped).stops).toEqual({
      unplanned: {
        unplannedStopId: unplanned._id.toHexString(),
        reasonId: jam._id.toHexString(),
        reasonName: 'Material jam',
        source: 'run_mode',
        startAt: iso(local('07:28')),
      },
      planned: null,
    })
    expect(rowOf(res.body, paused).stops).toEqual({
      unplanned: null,
      planned: {
        plannedStopId: planned._id.toHexString(),
        reasonId: changeover._id.toHexString(),
        reasonName: 'Changeover',
        source: 'scheduled',
        startedAt: iso(local('09:00')),
        plannedEndAt: iso(local('09:30')),
      },
    })
  })

  it('operators → [{ operatorId, name, checkedInAt }] newest first, name "Name Surname", an unknown user name: null', async () => {
    const [burak, unknown] = [oid(), oid()]
    floor.users.set(burak, { name: 'Burak', surname: 'Çelik' })
    const wc = workCenter({
      operators: [
        { operatorId: burak, checkedInAt: local('06:05') },
        { operatorId: unknown, checkedInAt: local('06:02') },
      ],
    })

    const res = await get(caller({ workCenterIds: [wc] }), { include: 'operators' })

    expect(rowOf(res.body, wc).operators).toEqual([
      { operatorId: burak, name: 'Burak Çelik', checkedInAt: iso(local('06:05')) },
      { operatorId: unknown, name: null, checkedInAt: iso(local('06:02')) },
    ])
  })

  it('oee → { status, oee, availability, productivity, quality, asOf } with unrounded ratios for the current shift', async () => {
    const wc = workCenter()
    // 12 minutes down in 282 minutes of the job so far
    await unplannedStop(wc, local('08:20'), local('08:32'))
    floor.countsPerMinute.set(counterOf(wc), 27)

    const res = await get(caller({ workCenterIds: [wc] }), { include: 'oee' })
    const detail = await calculate({
      workCenterId: wc,
      range: 'currentShift',
      userId: SYSTEM_IDENTITY,
    })

    expect(rowOf(res.body, wc).oee).toEqual({
      status: 'ok',
      oee: detail.oee.ratio,
      availability: detail.availability.ratio,
      productivity: detail.productivity.ratio,
      quality: detail.quality.ratio,
      asOf: iso(local('10:42')),
    })
    expect((rowOf(res.body, wc).oee as { availability: number }).availability).toBeCloseTo(
      270 / 282,
      10,
    )
  })

  it('oeePrevious → { status, oee, availability, productivity, quality, from, to } over the previous shift (Decision 9)', async () => {
    const wc = workCenter({ previous: NIGHT, jobStart: local('22:00', '2026-11-22') })
    await unplannedStop(wc, local('03:00'), local('03:30'))

    const res = await get(caller({ workCenterIds: [wc] }), { include: 'oeePrevious' })
    const previous = await calculate({
      workCenterId: wc,
      range: 'previousShift',
      userId: SYSTEM_IDENTITY,
    })

    expect(rowOf(res.body, wc).oeePrevious).toEqual({
      status: 'ok',
      oee: previous.oee.ratio,
      availability: previous.availability.ratio,
      productivity: previous.productivity.ratio,
      quality: previous.quality.ratio,
      from: iso(local('22:00', '2026-11-22')),
      to: iso(local('06:00')),
    })
    expect(previous.availability.ratio).toBeCloseTo(450 / 480, 10)
  })

  it('timeline → contiguous segments from the shift start to now, { kind, from, to, reasonId, jobOrderId }', async () => {
    const changeover = await reason('Changeover')
    const wc = workCenter()
    await unplannedStop(wc, local('08:00'), local('08:10'))
    await plannedStop(wc, changeover._id, local('09:00'), local('09:20'), local('09:20'))
    const job = jobOf(wc)

    const res = await get(caller({ workCenterIds: [wc] }), { include: 'timeline' })

    const segment = (kind: string, from: string, to: string, reasonId: string | null = null) => ({
      kind,
      from: iso(local(from)),
      to: iso(local(to)),
      reasonId,
      jobOrderId: job,
    })
    expect(rowOf(res.body, wc).timeline).toEqual([
      segment('running', '06:00', '08:00'),
      segment('unplanned_stop', '08:00', '08:10'),
      segment('running', '08:10', '09:00'),
      segment('planned_stop', '09:00', '09:20', changeover._id.toHexString()),
      segment('running', '09:20', '10:42'),
    ])
  })

  it.each([
    ['receiving when every bound tag edge device is online', 'online', 'online', 'receiving'],
    ['not_receiving when any bound tag device is offline', 'online', 'offline', 'not_receiving'],
    ['not_receiving when any bound tag device is unknown', 'unknown', 'online', 'not_receiving'],
  ] as const)('signal → %s', async (_name, run, counter, signal) => {
    const wc = workCenter()
    floor.devices.set(runTagOf(wc), run)
    floor.devices.set(counterOf(wc), counter)

    const res = await get(caller({ workCenterIds: [wc] }), { include: 'signal' })

    expect(rowOf(res.body, wc)).toMatchObject({ signal, errors: [] })
  })

  it('signal → null for a work center without bound tags, and no telemetry call when none has any', async () => {
    const wc = workCenter({ snapshot: { tagBindings: null } })

    const res = await get(caller({ workCenterIds: [wc] }), { include: 'signal' })

    expect(rowOf(res.body, wc)).toMatchObject({ signal: null, errors: [] })
    expect(callsTo('/internal/v1/historian/summaries:batch')).toEqual([])
  })

  it('meta.serverTime is present; meta.shifts groups the answered work centers current shifts by shiftId and startedAt with workCenterCount, whatever sections were asked', async () => {
    const ids = [workCenter(), workCenter(), workCenter(), workCenter({ shift: null })]

    const res = await get(caller({ workCenterIds: ids }), { include: 'job' })

    expect(res.body.meta).toEqual({
      serverTime: iso(local('10:42:11')),
      shifts: [
        {
          shiftId: MORNING_ID,
          name: 'Morning',
          startedAt: iso(local('06:00')),
          endsAt: iso(local('14:00')),
          workCenterCount: 3,
        },
      ],
    })
  })

  it('every instant ends in Z, durations are seconds, quantities and ratios are raw numbers; the wire shape matches spec §3.1 example', async () => {
    const burak = oid()
    floor.users.set(burak, { name: 'Burak', surname: 'Çelik' })
    const wc = workCenter({
      previous: NIGHT,
      running: { plannedStartAt: iso(local('06:00')), dueAt: iso(local('15:00')) },
      operators: [{ operatorId: burak, checkedInAt: local('06:02') }],
    })
    await unplannedStop(wc, local('10:28'), null)
    floor.devices.set(runTagOf(wc), 'online')
    floor.devices.set(counterOf(wc), 'online')

    const res = await get(caller({ workCenterIds: [wc] }), { include: ALL_SECTIONS })

    // The example of spec §3.1, the shapes compared key by key
    const example = {
      data: [
        {
          workCenterId: 'x',
          code: 'INJ-02',
          name: 'Injection 2',
          state: { value: 'unplanned_stop', since: 'x', asOf: 'x' },
          shift: { shiftId: 'x', name: 'Morning', startedAt: 'x', endsAt: 'x' },
          job: {
            jobOrderId: 'x',
            code: 'JO-1043',
            productId: 'x',
            productCode: 'P-1002',
            productName: 'Cap 38 mm blue',
            uom: 'pcs',
            targetQuantity: 20000,
            plannedStartAt: 'x',
            dueAt: 'x',
            startTime: 'x',
          },
          production: {
            produced: 6290,
            good: 6150,
            scrap: 120,
            adjustments: -20,
            expected: 7100,
            plannedSeconds: 12480,
            jobProduced: 6290,
            pace: 'behind',
            speed: null,
            asOf: 'x',
          },
          stops: {
            unplanned: {
              unplannedStopId: 'x',
              reasonId: null,
              reasonName: null,
              source: 'run_mode',
              startAt: 'x',
            },
            planned: null,
          },
          operators: [{ operatorId: 'x', name: 'Burak Çelik', checkedInAt: 'x' }],
          oee: {
            status: 'ok',
            oee: 0.615,
            availability: 0.899,
            productivity: 0.703,
            quality: 0.974,
            asOf: 'x',
          },
          oeePrevious: {
            status: 'ok',
            oee: 0.623,
            availability: 0.91,
            productivity: 0.7,
            quality: 0.978,
            from: 'x',
            to: 'x',
          },
          timeline: [{ kind: 'running', from: 'x', to: 'x', reasonId: null, jobOrderId: 'x' }],
          signal: 'receiving',
          errors: [],
        },
      ],
      meta: {
        serverTime: 'x',
        shifts: [
          { shiftId: 'x', name: 'Morning', startedAt: 'x', endsAt: 'x', workCenterCount: 10 },
        ],
      },
    }
    const shape = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.length > 0 ? [shape(value[0])] : []
      if (value !== null && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, shape(v)]))
      }
      return typeof value === 'string' || typeof value === 'number' ? typeof value : value
    }
    expect(res.status).toBe(200)
    expect(shape(res.body)).toEqual(shape(example))

    const instants: string[] = []
    const walk = (value: unknown) => {
      if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)) instants.push(value)
      else if (value && typeof value === 'object') Object.values(value).forEach(walk)
    }
    walk(res.body)
    expect(instants.length).toBeGreaterThan(15)
    for (const instant of instants)
      expect(instant).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    const row = rowOf(res.body, wc) as Record<string, Record<string, unknown>>
    expect(row.production?.plannedSeconds).toBe(282 * 60)
  })

  it('one monitoring.read line per request with the endpoint, the sections, the number of work centers, the downstream calls, the cache hits and misses, the passes computed and each section duration', async () => {
    const ids = [workCenter(), workCenter()]
    const info: MockInstance = vi.spyOn(logger, 'info')

    await get(caller({ workCenterIds: ids }), { include: 'state,oee,timeline' })

    const lines = logged(info, 'monitoring.read')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      event: 'monitoring.read',
      endpoint: 'work-centers',
      include: ['state', 'oee', 'timeline'],
      workCenters: 2,
      durationMs: expect.any(Number),
      downstreamCalls: { 'work-center': expect.any(Number), production: expect.any(Number) },
      cacheHits: expect.any(Number),
      cacheMisses: expect.any(Number),
      passes: 2,
      sections: {
        state: expect.any(Number),
        oee: expect.any(Number),
        timeline: expect.any(Number),
      },
    })
    const call = info.mock.calls.find(c => c[1]?.event === 'monitoring.read')
    expect(call?.[0]).toEqual(expect.any(String))
  })
})

// ── Pace ────────────────────────────────────────────────────────────────────

describe('pace', () => {
  const job = (startTime: string, dueAt: string | null) => ({
    startTime: local(startTime),
    targetQuantity: 20000,
    dueAt: dueAt ? local(dueAt) : null,
  })

  it('started 07:10, now 10:42, jobProduced 6,150 of 20,000, dueAt 18:00 → behind (29.0 a minute, finish 18:39)', () => {
    expect(paceOf(6150, job('07:10', '18:00'), local('10:42'))).toBe('behind')
    // The finish the spec works out: 13,850 left at 6,150 per 212 minutes
    const finish = local('10:42').getTime() + (13850 / (6150 / 212)) * 60_000
    expect(new Date(finish).toISOString().slice(11, 16)).toBe('15:39')
  })

  it('the same with dueAt 19:00 → on_pace', () => {
    expect(paceOf(6150, job('07:10', '19:00'), local('10:42'))).toBe('on_pace')
  })

  it('a computed finish exactly equal to dueAt → on_pace (finish ≤ dueAt)', () => {
    // 6,000 in 3 hours; 14,000 left take 7 hours: the finish is 17:00
    expect(paceOf(6000, job('07:00', '17:00'), local('10:00'))).toBe('on_pace')
    expect(paceOf(6000, job('07:00', '16:59'), local('10:00'))).toBe('behind')
  })

  it('jobProduced 0 → not_started', () => {
    expect(paceOf(0, job('07:10', '18:00'), local('10:42'))).toBe('not_started')
  })

  it('no dueAt → null', () => {
    expect(paceOf(6150, job('07:10', null), local('10:42'))).toBeNull()
  })

  it('jobProduced 0 and no dueAt → not_started (the rules are an ordered chain)', () => {
    expect(paceOf(0, job('07:10', null), local('10:42'))).toBe('not_started')
  })

  it('no running job order (jobProduced null) → null', () => {
    expect(paceOf(null, null, local('10:42'))).toBeNull()
    expect(paceOf(null, job('07:10', '18:00'), local('10:42'))).toBeNull()
  })

  it('a job order that started at or after the pass to was not measured by it → null', () => {
    expect(paceOf(6150, job('10:42', '18:00'), local('10:42'))).toBeNull()
  })

  it.each([
    ['18:00', 'behind'],
    ['19:00', 'on_pace'],
  ])('production.pace on the row: started 07:10, 6,150 made by 10:42, dueAt %s → %s', async (dueAt, pace) => {
    now(local('10:42:05'))
    const wc = workCenter({ jobStart: local('07:10'), running: { dueAt: iso(local(dueAt)) } })
    floor.countsPerMinute.set(counterOf(wc), 6150 / 212)

    const res = await get(caller({ workCenterIds: [wc] }), { include: 'production' })

    const production = rowOf(res.body, wc).production as Record<string, unknown>
    expect(production.jobProduced).toBeCloseTo(6150, 6)
    expect(production.pace).toBe(pace)
  })
})

// ── Edge cases ──────────────────────────────────────────────────────────────

describe('GET /monitoring/work-centers: edge cases', () => {
  it('[HIGH] a work center with no current shift → shift, production, oee, oeePrevious and timeline null with monitoring.no_context, while state, job, stops, operators and signal are present (Review Focus 1)', async () => {
    const operator = oid()
    floor.users.set(operator, { name: 'Ayşe', surname: 'Yılmaz' })
    const wc = workCenter({
      shift: null,
      previous: NIGHT,
      operators: [{ operatorId: operator, checkedInAt: local('06:01') }],
    })
    await unplannedStop(wc, local('10:30'), null)
    floor.devices.set(runTagOf(wc), 'online')
    floor.devices.set(counterOf(wc), 'online')

    const res = await get(caller({ workCenterIds: [wc] }), { include: ALL_SECTIONS })

    const row = rowOf(res.body, wc)
    for (const section of PERIOD_SECTIONS) expect(row[section]).toBeNull()
    expect(row.errors).toEqual(
      PERIOD_SECTIONS.map(section => ({
        section,
        code: 'monitoring.no_context',
        message: translation('en').monitoring?.no_context,
      })),
    )
    expect(row.state).toMatchObject({ value: 'unplanned_stop' })
    expect(row.job).toMatchObject({ jobOrderId: jobOf(wc) })
    expect(row.stops).toMatchObject({ unplanned: { startAt: iso(local('10:30')) } })
    expect(row.operators).toEqual([
      { operatorId: operator, name: 'Ayşe Yılmaz', checkedInAt: iso(local('06:01')) },
    ])
    expect(row.signal).toBe('receiving')
    expect(callsTo('/internal/v1/job-order-windows:batch')).toEqual([])
    expect(res.body.meta.shifts).toEqual([])
  })

  it('[HIGH] work centers on Morning 06:00–14:00 and Day 07:00–19:00 → meta.shifts lists both with their work center counts (Review Focus 4)', async () => {
    const day = occurrence(local('07:00'), local('19:00'), 'Day', DAY_ID)
    const ids = [
      workCenter(),
      workCenter({ shift: day }),
      workCenter(),
      workCenter({ shift: day }),
      workCenter(),
    ]

    const res = await get(caller({ workCenterIds: ids }), { include: 'state' })

    expect(res.body.meta.shifts).toEqual([
      {
        shiftId: MORNING_ID,
        name: 'Morning',
        startedAt: iso(local('06:00')),
        endsAt: iso(local('14:00')),
        workCenterCount: 3,
      },
      {
        shiftId: DAY_ID,
        name: 'Day',
        startedAt: iso(local('07:00')),
        endsAt: iso(local('19:00')),
        workCenterCount: 2,
      },
    ])
  })

  it('[HIGH] the operators stub answers 503 → HTTP 200, operators null with monitoring.section_unavailable in errors, the other sections present, and one warn line monitoring.section_failed with the section and the error', async () => {
    const wc = workCenter({ operators: [{ operatorId: oid(), checkedInAt: local('06:01') }] })
    floor.failing.set('/internal/v1/operators/active:batch', 503)
    const warn = vi.spyOn(logger, 'warn')

    const res = await get(caller({ workCenterIds: [wc] }), { include: 'state,job,operators' })

    expect(res.status).toBe(200)
    const row = rowOf(res.body, wc)
    expect(row.operators).toBeNull()
    expect(row.errors).toEqual([
      {
        section: 'operators',
        code: 'monitoring.section_unavailable',
        message: translation('en').monitoring?.section_unavailable,
      },
    ])
    expect(row.state).toMatchObject({ value: 'running' })
    expect(row.job).toMatchObject({ jobOrderId: jobOf(wc) })
    const failed = logged(warn, 'monitoring.section_failed')
    expect(failed).toEqual([
      expect.objectContaining({ section: 'operators', error: 'error.work_center_unreachable' }),
    ])
  })

  it('[Ruling 24] 10 s into a shift, a job running since 2 h before it → jobProduced is its production since its start and pace is computed; oee has no context yet and the other rows keep theirs', async () => {
    now(local('10:40:10'))
    const late = occurrence(local('10:40'), local('18:40'), 'Late', oid())
    const wc = workCenter({
      shift: late,
      jobStart: local('08:40'),
      running: { dueAt: iso(local('18:00')) },
    })
    const other = workCenter()

    const res = await get(caller({ workCenterIds: [wc, other] }), { include: 'production,oee' })

    expect(res.status).toBe(200)
    expect(rowOf(res.body, wc).errors).toEqual([])
    // 120 minutes at 30 a minute; the 16,400 left at that rate finish at 19:47, after 18:00
    expect(rowOf(res.body, wc).production).toMatchObject({
      produced: 0,
      plannedSeconds: 0,
      jobProduced: IDEAL_PER_MINUTE * 120,
      pace: 'behind',
      asOf: iso(local('10:40')),
    })
    expect(rowOf(res.body, wc).oee).toMatchObject({ status: 'no_context' })
    expect(rowOf(res.body, other)).toMatchObject({ errors: [], oee: { status: 'ok' } })
  })

  it('a current shift with no previous shift (calendars start today) → oeePrevious is null with no error entry', async () => {
    const wc = workCenter({ previous: null })

    const res = await get(caller({ workCenterIds: [wc] }), { include: 'oeePrevious' })

    expect(rowOf(res.body, wc)).toMatchObject({ oeePrevious: null, errors: [] })
  })

  it('a count-based work center bound to a speed tag among many → only its period sections null with error.tag_kind_mismatch, the other rows keep theirs, one warn line per section naming it (Ruling 20) and one per load naming the work center and the tag', async () => {
    const [a, broken, c] = [workCenter(), workCenter(), workCenter()]
    // Telemetry's answer when produced counts are asked of a tag that is not a counter
    floor.tagErrors.set(counterOf(broken), 'historian.counter_only')
    const warn = vi.spyOn(logger, 'warn')

    const res = await get(caller({ workCenterIds: [a, broken, c] }), {
      include: 'state,production,oee,timeline',
    })

    expect(res.status).toBe(200)
    expect(rowOf(res.body, broken)).toMatchObject({
      state: { value: 'running' },
      production: null,
      oee: null,
      timeline: null,
    })
    const message = translation('en').error?.tag_kind_mismatch
    expect(message).toEqual(expect.any(String))
    expect(rowOf(res.body, broken).errors).toEqual(
      ['production', 'oee', 'timeline'].map(section => ({
        section,
        code: 'error.tag_kind_mismatch',
        message,
      })),
    )
    for (const id of [a, c]) {
      expect(rowOf(res.body, id).errors).toEqual([])
      expect(rowOf(res.body, id).oee).toMatchObject({ status: 'ok' })
    }
    const failed = logged(warn, 'monitoring.section_failed')
    expect(failed.map(f => f?.section)).toEqual(['production', 'oee', 'timeline'])
    for (const line of failed) expect(line).toMatchObject({ workCenterIds: [broken] })
    expect(logged(warn, 'oee.tag_kind_mismatch')).toEqual([
      {
        event: 'oee.tag_kind_mismatch',
        workCenterId: broken,
        tagId: counterOf(broken),
        code: 'error.tag_kind_mismatch',
        cause: 'historian.counter_only',
      },
    ])
  })

  it('GET /oee for a count-based work center bound to a speed tag → 409 error.tag_kind_mismatch, not telemetry unreachable', async () => {
    const broken = workCenter()
    floor.tagErrors.set(counterOf(broken), 'historian.counter_only')
    const app = express()
    app.use(i18n)
    app.use((req, _res, next) => {
      req.user = caller({ permissions: ['readOee'], workCenterIds: [broken] })
      next()
    })
    app.use(oeeRoutes)
    app.use(errorHandler)

    const res = await request(app).get(`/oee?workCenterId=${broken}&range=currentShift`)

    expect(res.status).toBe(409)
    expect(res.body.error).toEqual({
      code: 'error.tag_kind_mismatch',
      message: translation('en').error?.tag_kind_mismatch,
    })
  })

  it('a TypeError thrown in a section read → one error.unexpected line at error level with its stack; the answer is unchanged: that section null with monitoring.section_unavailable', async () => {
    const wc = workCenter()
    vi.spyOn(stopsRepository, 'findMonitoringStops').mockRejectedValue(
      new TypeError('stops is not iterable'),
    )
    const warn = vi.spyOn(logger, 'warn')
    const error = vi.spyOn(logger, 'error')

    const res = await get(caller({ workCenterIds: [wc] }), { include: 'job,stops' })

    expect(res.status).toBe(200)
    expect(rowOf(res.body, wc)).toMatchObject({
      job: { startTime: iso(local('06:00')) },
      stops: null,
    })
    expect(rowOf(res.body, wc).errors.map(e => [e.section, e.code])).toEqual([
      ['stops', 'monitoring.section_unavailable'],
    ])
    expect(logged(error, 'error.unexpected')).toEqual([
      expect.objectContaining({
        section: 'stops',
        error: 'stops is not iterable',
        stack: expect.stringContaining('TypeError: stops is not iterable'),
      }),
    ])
    expect(logged(warn, 'monitoring.section_failed')).toEqual([])
  })

  it("a TypeError thrown computing one work center's pass → its period sections null with monitoring.section_unavailable as before, the others answered, one error.unexpected line per section with the stack naming it", async () => {
    const [a, broken] = [workCenter(), workCenter()]
    const compute = oeeCompute.computePass
    vi.spyOn(oeeCompute, 'computePass').mockImplementation((ctx, r) => {
      if (r.workCenterId === broken) {
        throw new TypeError("Cannot read properties of undefined (reading 'ratio')")
      }
      return compute(ctx, r)
    })
    const warn = vi.spyOn(logger, 'warn')
    const error = vi.spyOn(logger, 'error')

    const res = await get(caller({ workCenterIds: [a, broken] }), { include: 'oee,timeline' })

    expect(res.status).toBe(200)
    expect(rowOf(res.body, broken).errors.map(e => [e.section, e.code])).toEqual([
      ['oee', 'monitoring.section_unavailable'],
      ['timeline', 'monitoring.section_unavailable'],
    ])
    expect(rowOf(res.body, a)).toMatchObject({ errors: [], oee: { status: 'ok' } })
    const lines = logged(error, 'error.unexpected')
    expect(lines.map(l => l?.section)).toEqual(['oee', 'timeline'])
    for (const line of lines) {
      expect(line).toMatchObject({
        workCenterIds: [broken],
        error: "Cannot read properties of undefined (reading 'ratio')",
        stack: expect.stringContaining('TypeError'),
      })
    }
    expect(logged(warn, 'monitoring.section_failed')).toEqual([])
  })

  it('the shifts read failing → shift and the period sections null with monitoring.section_unavailable on every row, state and job present, meta.shifts null', async () => {
    const ids = [workCenter(), workCenter()]
    floor.failing.set('/internal/v1/work-centers/shifts:batch', 503)

    const res = await get(caller({ workCenterIds: ids }), { include: 'state,job,shift,oee' })

    expect(res.status).toBe(200)
    for (const id of ids) {
      const row = rowOf(res.body, id)
      expect(row).toMatchObject({ state: { value: 'running' }, shift: null, oee: null })
      expect(row.job).not.toBeNull()
      expect(row.errors.map(e => [e.section, e.code])).toEqual([
        ['shift', 'monitoring.section_unavailable'],
        ['oee', 'monitoring.section_unavailable'],
      ])
    }
    expect(res.body.meta.shifts).toBeNull()
  })

  it('production not answering → a work center with an open stop still shows it; one without gets state null with monitoring.section_unavailable (spec §4.5)', async () => {
    const stopped = workCenter()
    await unplannedStop(stopped, local('10:20'), null)
    const other = workCenter()
    floor.failing.set('/internal/v1/work-center-jobs:batch', 503)

    const res = await get(caller({ workCenterIds: [stopped, other] }), { include: 'state,job' })

    expect(res.status).toBe(200)
    expect(rowOf(res.body, stopped)).toMatchObject({
      state: { value: 'unplanned_stop', since: iso(local('10:20')) },
      job: null,
    })
    expect(rowOf(res.body, stopped).errors.map(e => e.section)).toEqual(['job'])
    expect(rowOf(res.body, other)).toMatchObject({ state: null, job: null })
    expect(rowOf(res.body, other).errors.map(e => [e.section, e.code])).toEqual([
      ['state', 'monitoring.section_unavailable'],
      ['job', 'monitoring.section_unavailable'],
    ])
  })

  it('a running job order whose product standard is missing → the request answers 200 and the other rows keep their sections', async () => {
    const [a, b] = [workCenter(), workCenter()]
    floor.standards.set(jobOf(b), [])

    const res = await get(caller({ workCenterIds: [a, b] }), { include: 'state,production,oee' })

    expect(res.status).toBe(200)
    expect(rowOf(res.body, a)).toMatchObject({ errors: [], oee: { status: 'ok' } })
    expect(rowOf(res.body, b)).toMatchObject({
      state: { value: 'running' },
      production: { expected: 0, plannedSeconds: 282 * 60 },
    })
  })

  it('the error entries messages come from the performance locales in every language', async () => {
    const languages = readdirSync(LOCALES)
    expect(languages.sort()).toEqual(['en', 'tr'])
    for (const language of languages) {
      const text = translation(language)
      expect(text.monitoring?.section_unavailable).toEqual(expect.any(String))
      expect(text.monitoring?.no_context).toEqual(expect.any(String))
      expect(text.error?.tag_kind_mismatch).toEqual(expect.any(String))

      floor = stubFloor()
      const wc = workCenter({ shift: null })
      floor.failing.set('/internal/v1/operators/active:batch', 503)
      const res = await get(
        caller({ permissions: ['readSchedules', 'readOperators'], workCenterIds: [wc] }),
        { include: 'shift,operators,oee' },
        language,
      )

      expect(rowOf(res.body, wc).errors).toEqual([
        { section: 'shift', code: 'monitoring.no_context', message: text.monitoring?.no_context },
        {
          section: 'operators',
          code: 'monitoring.section_unavailable',
          message: text.monitoring?.section_unavailable,
        },
        {
          section: 'oee',
          code: 'auth.insufficient_permissions',
          message: text.auth?.insufficient_permissions,
        },
      ])
    }
  })
})

// ── A downstream that never answers ─────────────────────────────────────────

describe('GET /monitoring/work-centers: a downstream that never answers', () => {
  const measured = { ...callDeadlineMs }
  // Short deadlines, so a hung call ends in a test's time
  const DEADLINE_MS = 300

  afterEach(() => {
    Object.assign(callDeadlineMs, measured)
  })

  it.each([
    ['telemetry', '/internal/v1/historian/summaries:batch', 'signal'],
    ['production', '/internal/v1/work-center-jobs:batch', 'job'],
    ['work-center', '/internal/v1/operators/active:batch', 'operators'],
    ['user', '/internal/v1/users/names:batch', 'operators'],
  ] as const)(
    '%s accepting %s and never answering → %s fails at its deadline with monitoring.section_unavailable, the other sections answer',
    async (target, path, section) => {
      const operatorId = oid()
      floor.users.set(operatorId, { name: 'Burak', surname: 'Çelik' })
      const wc = workCenter({ operators: [{ operatorId, checkedInAt: local('06:02') }] })
      floor.devices.set(runTagOf(wc), 'online')
      floor.devices.set(counterOf(wc), 'online')
      // Only this service's deadline is shortened: its client must apply its own
      callDeadlineMs[target] = DEADLINE_MS
      floor.hanging.add(path)

      const started = performance.now()
      const res = await get(caller({ workCenterIds: [wc] }), {
        include: 'stops,job,operators,signal',
      })
      const tookMs = performance.now() - started

      expect(res.status).toBe(200)
      expect(tookMs).toBeGreaterThanOrEqual(DEADLINE_MS - 50)
      expect(tookMs).toBeLessThan(DEADLINE_MS + 3000)
      const row = rowOf(res.body, wc)
      expect(row.errors.map(e => [e.section, e.code])).toEqual([
        [section, 'monitoring.section_unavailable'],
      ])
      expect(row[section]).toBeNull()
      for (const other of ['stops', 'job', 'operators', 'signal'].filter(s => s !== section)) {
        expect(row[other], other).not.toBeNull()
      }
      expect(callsTo(path)).toHaveLength(1)
    },
    15_000,
  )
})

// ── Cost ────────────────────────────────────────────────────────────────────

describe('GET /monitoring/work-centers: cost', () => {
  it('[HIGH] include=state,stops,job,operators,signal → equal downstream calls for 1, 10 and 50 work centers', async () => {
    const ids = Array.from({ length: 50 }, () =>
      workCenter({ operators: [{ operatorId: oid(), checkedInAt: local('06:01') }] }),
    )
    const info = vi.spyOn(logger, 'info')
    const measured: Array<Record<string, number>> = []

    for (const n of [1, 10, 50]) {
      await redisClient.flushall()
      info.mockClear()
      const res = await get(caller({ workCenterIds: ids.slice(0, n) }), {
        include: 'state,stops,job,operators,signal',
      })
      expect(res.body.data).toHaveLength(n)
      measured.push(logged(info, 'monitoring.read')[0]?.downstreamCalls as Record<string, number>)
    }

    // Snapshots, shifts (for meta.shifts) and check-ins; running jobs; names; device statuses
    expect(measured[0]).toEqual({ 'work-center': 3, production: 1, user: 1, telemetry: 1 })
    expect(measured[1]).toEqual(measured[0])
    expect(measured[2]).toEqual(measured[0])
  })

  it('[HIGH] include=oee,production,timeline → one loadContexts; a following GET /oee/series for the same work center within 30 s computes 0 passes (shared full pass, hour step)', async () => {
    const wc = workCenter()
    const loads = vi.spyOn(oeeLoad, 'loadContexts')

    const res = await get(caller({ workCenterIds: [wc] }), { include: 'oee,production,timeline' })
    now(local('10:42:25'))
    const series = await withRequestMetrics(() =>
      getSeries({ workCenterId: wc, range: 'currentShift', userId: SYSTEM_IDENTITY }),
    )

    expect(rowOf(res.body, wc).errors).toEqual([])
    expect(loads).toHaveBeenCalledOnce()
    expect(loads.mock.calls[0]?.[0]).toEqual([
      {
        workCenterId: wc,
        from: local('06:00'),
        to: local('10:42'),
        end: local('14:00'),
        step: 'hour',
        variant: 'full',
      },
    ])
    expect(series.metrics.passes).toBe(0)
    expect(series.result.total.oee.ratio).toBe((rowOf(res.body, wc).oee as { oee: number }).oee)
  })

  it('oeePrevious uses a full pass over the previous shift with no buckets, kept until the current shift ends, and reads only its summary part, loaded as history', async () => {
    const wc = workCenter({ previous: NIGHT })
    const passes = vi.spyOn(passCache, 'getPasses')

    await get(caller({ workCenterIds: [wc] }), { include: 'oeePrevious' })

    expect(passes).toHaveBeenCalledOnce()
    expect(passes.mock.calls[0]).toEqual([
      [
        {
          workCenterId: wc,
          from: local('22:00', '2026-11-22'),
          to: local('06:00'),
          end: local('06:00'),
          step: null,
          variant: 'full',
          keepUntil: local('14:00'),
        },
      ],
      ['summary'],
    ])
    expect(passes.mock.calls[0]?.[0].map(r => passCache.passLoadOf(r))).toEqual(['history'])
  })

  it("[HIGH] the Live floor's current-shift passes load in the current shift's lane (owner, 2026-11-30)", async () => {
    const wc = workCenter()
    const passes = vi.spyOn(passCache, 'getPasses')

    await get(caller({ workCenterIds: [wc] }), { include: 'oee' })

    expect(passes).toHaveBeenCalledOnce()
    expect(passes.mock.calls[0]?.[0].map(r => passCache.passLoadOf(r))).toEqual(['currentShift'])
  })
})

// ── Permissions ─────────────────────────────────────────────────────────────

describe('GET /monitoring/work-centers: permissions', () => {
  const forbidden = (section: string) => ({
    section,
    code: 'auth.insufficient_permissions',
    message: translation('en').auth?.insufficient_permissions,
  })

  it('[CRITICAL] a caller with readJobOrders only, asking state,job,oee → job present; state and oee null with auth.insufficient_permissions; HTTP 200', async () => {
    const wc = workCenter()

    const res = await get(caller({ permissions: ['readJobOrders'], workCenterIds: [wc] }), {
      include: 'state,job,oee',
    })

    expect(res.status).toBe(200)
    const row = rowOf(res.body, wc)
    expect(row).toMatchObject({ state: null, oee: null, job: { jobOrderId: jobOf(wc) } })
    expect(row.errors).toEqual([forbidden('state'), forbidden('oee')])
    // Nothing is read for a section the caller may not see
    expect(callsTo('/internal/v1/work-centers/shifts:batch')).toEqual([])
    expect(callsTo('/internal/v1/job-order-windows:batch')).toEqual([])
  })

  const SECTION_NEEDS: Array<[string, string[]]> = [
    ['state', ['readUnplannedStops', 'readPlannedStops']],
    ['stops', ['readUnplannedStops', 'readPlannedStops']],
    ['shift', ['readSchedules']],
    ['job', ['readJobOrders']],
    ['production', ['readJobOrders', 'readProductionAdjustments']],
    ['operators', ['readOperators']],
    ['oee', ['readOee']],
    ['oeePrevious', ['readOee']],
    ['timeline', ['readJobOrders', 'readUnplannedStops', 'readPlannedStops']],
    ['signal', ['readEdgeDevices']],
  ]

  it.each(SECTION_NEEDS)('%s with exactly %j → answered', async (section, needs) => {
    const wc = workCenter({ previous: NIGHT })

    const res = await get(caller({ permissions: needs, workCenterIds: [wc] }), {
      include: section,
    })

    expect(rowOf(res.body, wc).errors).toEqual([])
  })

  it.each(
    SECTION_NEEDS.flatMap(([section, needs]) =>
      needs.map(missing => [section, missing, needs.filter(p => p !== missing)] as const),
    ),
  )('[CRITICAL] %s without %s → null with auth.insufficient_permissions', async (section, _missing, held) => {
    const wc = workCenter({ previous: NIGHT })

    const res = await get(caller({ permissions: [...held], workCenterIds: [wc] }), {
      include: section,
    })

    expect(res.status).toBe(200)
    expect(rowOf(res.body, wc)[section]).toBeNull()
    expect(rowOf(res.body, wc).errors).toEqual([forbidden(section)])
  })

  it('[CRITICAL] meta.shifts is absent when the caller lacks readSchedules', async () => {
    const wc = workCenter()

    const res = await get(caller({ permissions: ['readJobOrders'], workCenterIds: [wc] }))

    expect(res.body.meta).toEqual({ serverTime: iso(local('10:42:11')) })
  })

  it('[CRITICAL] a caller whose permissions are * → every section answered', async () => {
    const wc = workCenter({ previous: NIGHT })
    floor.devices.set(runTagOf(wc), 'online')
    floor.devices.set(counterOf(wc), 'online')

    const res = await get(caller({ permissions: ['*'], workCenterIds: [wc] }), {
      include: ALL_SECTIONS,
    })

    const row = rowOf(res.body, wc)
    expect(row.errors).toEqual([])
    for (const section of ALL_SECTIONS.split(',')) {
      expect(row[section], section).not.toBeNull()
      expect(row[section], section).not.toBeUndefined()
    }
  })
})
