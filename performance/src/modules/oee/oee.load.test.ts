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

// Snapshots and policies are cached on a real Redis. Performance builds its clients from REDIS_URL
// when their module loads, so Redis starts before the imports below run.
const { redis } = await vi.hoisted(async () => {
  const { startRedisTestContainer } = await import('@mes/testing')
  const redis = await startRedisTestContainer()
  process.env.REDIS_URL = redis.url
  return { redis }
})

import { Types } from 'mongoose'
import { logger } from '../../lib/logger.js'
import { closeRedis, initRedis, redisClient } from '../../lib/redis.js'
import { withRequestMetrics } from '../../lib/request-metrics.js'
import { sliceLimits } from '../../lib/slices.js'
import { PlannedStop } from '../planned-stop/planned-stop.model.js'
import { bootstrapSystemReasons } from '../reason/reason.bootstrap.js'
import { UnplannedStop } from '../unplanned-stop/unplanned-stop.model.js'
import * as oeeCompute from './oee.compute.js'
import { computePass, type PassRequest } from './oee.compute.js'
import { loadContexts } from './oee.load.js'
import { findStopsForOee, findStopsForOeeBatch } from './oee.repository.js'

// ── The other services, stubbed at HTTP ──────────────────────────────────────

type RawJob = {
  _id: string
  workCenterId: string
  productId: string
  uom: string | null
  startTime: string
  endTime: string | null
}

type FloorWorkCenter = {
  snapshot: Record<string, unknown>
  jobs: RawJob[]
}

type SummaryWire = { from: string; to: string }
type SummaryItemWire = {
  tagId: string
  produced?: SummaryWire[]
  speed?: SummaryWire[]
  latest?: true
}

const MIN = 60_000
const COUNTS_PER_MINUTE = 30
const SPEED = 300
const LATEST_AT = '2026-01-15T09:59:00.000Z'
const at = (hhmm: string, day = '15') => new Date(`2026-01-${day}T${hhmm}:00.000Z`)

let floor = new Map<string, FloorWorkCenter>()
let calls: Array<{ path: string; body: Record<string, unknown> }> = []

const minutesOf = (w: SummaryWire) => (Date.parse(w.to) - Date.parse(w.from)) / MIN

// Telemetry answers each window from a steady counter or speed, in request order
const steadyTelemetry = (item: SummaryItemWire): unknown => {
  const answer: Record<string, unknown> = {}
  if (item.produced) {
    const windows = item.produced.map(w => ({
      from: w.from,
      to: w.to,
      value: COUNTS_PER_MINUTE * minutesOf(w),
      qualityFlags: [],
    }))
    answer.produced = { windows, total: windows.reduce((s, w) => s + w.value, 0) }
  }
  if (item.speed) {
    const windows = item.speed.map(w => {
      const durationMs = minutesOf(w) * MIN
      return {
        from: w.from,
        to: w.to,
        durationMs,
        timeWeightedAverage: SPEED,
        valueArea: SPEED * durationMs,
        sampleCount: 1,
      }
    })
    answer.speed = { windows, total: { durationMs: 0, timeWeightedAverage: 0, valueArea: 0 } }
  }
  if (item.latest) answer.latest = { value: SPEED, occurredAt: LATEST_AT }
  return answer
}

let telemetry: (item: SummaryItemWire) => unknown = steadyTelemetry

const overlaps = (job: RawJob, from: string, to: string) =>
  Date.parse(job.startTime) < Date.parse(to) &&
  (job.endTime === null || Date.parse(job.endTime) > Date.parse(from))

function answer(path: string, body: Record<string, unknown>): unknown {
  switch (path) {
    case '/internal/v1/work-centers:batch':
      return Object.fromEntries(
        (body.ids as string[]).map(id => [id, floor.get(id)?.snapshot ?? null]),
      )
    case '/internal/v1/job-order-windows:batch':
      return Object.fromEntries(
        (body.items as Array<{ workCenterId: string; from: string; to: string }>).map(i => [
          i.workCenterId,
          (floor.get(i.workCenterId)?.jobs ?? []).filter(j => overlaps(j, i.from, i.to)),
        ]),
      )
    case '/internal/v1/work-center-jobs:batch':
      return Object.fromEntries(
        (body.workCenterIds as string[]).map(id => {
          const running = floor.get(id)?.jobs.find(j => j.endTime === null)
          return [
            id,
            {
              running: running
                ? {
                    jobOrderId: running._id,
                    code: 'JO',
                    productId: running.productId,
                    productCode: null,
                    productName: null,
                    uom: running.uom,
                    targetQuantity: 1000,
                    plannedStartAt: null,
                    dueAt: null,
                    startTime: running.startTime,
                  }
                : null,
              lastEndedAt: null,
            },
          ]
        }),
      )
    case '/internal/v1/product-standards/timelines:batch':
      return {
        items: (body.items as Array<{ jobOrderId: string }>).map(i => ({
          jobOrderId: i.jobOrderId,
          standards: [
            {
              _id: 'std',
              validFrom: '2025-01-01T00:00:00.000Z',
              idealOutputPerMinute: COUNTS_PER_MINUTE,
              counterMultiplier: 1,
              idealSpeed: SPEED,
            },
          ],
          qualityFlags: [],
        })),
      }
    case '/internal/v1/job-order-records:batch': {
      const ids = (body.items as Array<{ jobOrderId: string }>).map(i => i.jobOrderId)
      return {
        quantityAdjustmentsByJobOrderId: Object.fromEntries(ids.map(id => [id, []])),
        scrapEntriesByJobOrderId: Object.fromEntries(ids.map(id => [id, []])),
      }
    }
    case '/internal/v1/historian/summaries:batch':
      return Object.fromEntries(
        (body.items as SummaryItemWire[]).map(item => [item.tagId, telemetry(item)]),
      )
    default:
      throw new Error(`no stub for ${path}`)
  }
}

const fetchStub = async (url: string, init?: RequestInit) => {
  const path = new URL(url).pathname
  const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
  calls.push({ path, body })
  return { ok: true, status: 200, json: async () => ({ data: answer(path, body) }) }
}

const callsTo = (path: string) => calls.filter(c => c.path === path)

// The fields of the lines a logger spy saw with the event
const logged = (spy: MockInstance, event: string) =>
  spy.mock.calls
    .map(c => c[1] as Record<string, unknown> | undefined)
    .filter(fields => fields?.event === event)

// ── The floor ────────────────────────────────────────────────────────────────

const oid = () => new Types.ObjectId().toHexString()
const REASON = new Types.ObjectId()
const OWNER = new Types.ObjectId()

const countBased = (id: string) => ({
  _id: id,
  type: 'physical',
  productivityMode: 'count_based',
  status: 'active',
  tagBindings: { productionCounterTagId: `counter-${id}` },
})

const speedBased = (id: string) => ({
  _id: id,
  type: 'physical',
  productivityMode: 'speed_based',
  status: 'active',
  tagBindings: { speedTagId: `speed-${id}` },
})

const rawJob = (
  workCenterId: string,
  startTime: Date,
  endTime: Date | null,
  uom: string | null = 'pcs',
): RawJob => ({
  _id: oid(),
  workCenterId,
  productId: oid(),
  uom,
  startTime: startTime.toISOString(),
  endTime: endTime?.toISOString() ?? null,
})

const plannedStop = (workCenterId: string, start: Date, end: Date, status = 'closed') => ({
  workCenterId: new Types.ObjectId(workCenterId),
  reasonId: REASON,
  plannedOwnerId: OWNER,
  source: 'manual',
  startMode: 'automatic',
  status,
  plannedStartAt: start,
  plannedEndAt: end,
  actualStartAt: status === 'planned' ? null : start,
  actualEndAt: status === 'closed' ? end : null,
  createdBy: null,
})

const unplannedStop = (workCenterId: string, start: Date, end: Date | null) => ({
  workCenterId: new Types.ObjectId(workCenterId),
  reasonId: null,
  source: 'manual',
  startAt: start,
  endAt: end,
  createdBy: null,
})

// n work centers, each with a job running since 05:00, a planned and an unplanned stop
async function seedFloor(n: number): Promise<string[]> {
  const ids = Array.from({ length: n }, oid)
  for (const id of ids) {
    floor.set(id, { snapshot: countBased(id), jobs: [rawJob(id, at('05:00'), null)] })
  }
  await PlannedStop.insertMany(ids.map(id => plannedStop(id, at('07:00'), at('07:10'))))
  await UnplannedStop.insertMany(ids.map(id => unplannedStop(id, at('08:00'), at('08:05'))))
  return ids
}

const shiftRequest = (workCenterId: string, over: Partial<PassRequest> = {}): PassRequest => ({
  workCenterId,
  from: at('06:00'),
  to: at('10:00'),
  end: at('14:00'),
  step: 'hour',
  variant: 'full',
  ...over,
})

beforeAll(async () => {
  await initRedis()
})

afterAll(async () => {
  await closeRedis()
  await redis.stop()
})

beforeEach(async () => {
  floor = new Map()
  calls = []
  telemetry = steadyTelemetry
  vi.stubGlobal('fetch', fetchStub)
  await redisClient.flushall()
  await bootstrapSystemReasons()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

// ── loadContexts ─────────────────────────────────────────────────────────────

describe('loadContexts in slices of the event loop', () => {
  const measured = { ...sliceLimits }
  afterEach(() => {
    Object.assign(sliceLimits, measured)
  })

  it("[HIGH] lets waiting work run between the requests' telemetry windows, not only after the last", async () => {
    sliceLimits.ms = 0
    const ids = await seedFloor(10)
    const order: string[] = []
    const windows = oeeCompute.telemetryWindows
    vi.spyOn(oeeCompute, 'telemetryWindows').mockImplementation((facts, request) => {
      if (order.length === 0) setImmediate(() => order.push('waiting work'))
      order.push('windows')
      return windows(facts, request)
    })

    const contexts = await loadContexts(ids.map(id => shiftRequest(id)))

    expect(contexts.size).toBe(10)
    expect(order.filter(o => o === 'windows')).toHaveLength(10)
    expect(order.indexOf('waiting work')).toBeGreaterThan(0)
    expect(order.indexOf('waiting work')).toBeLessThan(order.lastIndexOf('windows'))
  })

  it('loads exactly the contexts one unsliced load gives', async () => {
    const ids = await seedFloor(10)
    sliceLimits.ms = 1_000_000
    const whole = [...(await loadContexts(ids.map(id => shiftRequest(id)))).values()]
    calls = []
    await redisClient.flushall()
    await bootstrapSystemReasons()
    sliceLimits.ms = 0
    const sliced = [...(await loadContexts(ids.map(id => shiftRequest(id)))).values()]
    expect(sliced).toEqual(whole)
  })
})

describe('loadContexts', () => {
  it('makes the same downstream calls for 1, 10 and 50 requests', async () => {
    const ids = await seedFloor(50)
    const measured: Array<{ requests: number; calls: Record<string, number>; ms: number }> = []

    for (const n of [1, 10, 50]) {
      await redisClient.flushall()
      const requests = ids.slice(0, n).map(id => shiftRequest(id))
      const started = performance.now()
      const { result, metrics } = await withRequestMetrics(() => loadContexts(requests))
      measured.push({
        requests: n,
        calls: metrics.downstreamCalls,
        ms: performance.now() - started,
      })
      expect(result.size).toBe(n)
    }

    // The same 50 again with the snapshot and policy caches warm, for the record
    const warmStarted = performance.now()
    const warm = await withRequestMetrics(() => loadContexts(ids.map(id => shiftRequest(id))))
    logger.info('Load measurement', {
      event: 'test.oee_load.measured',
      measured,
      warm50: { calls: warm.metrics.downstreamCalls, ms: performance.now() - warmStarted },
    })
    expect(measured[0]?.calls).toEqual({ 'work-center': 1, production: 4, telemetry: 1 })
    expect(measured[1]?.calls).toEqual(measured[0]?.calls)
    expect(measured[2]?.calls).toEqual(measured[0]?.calls)
  })

  it('puts every telemetry window of every request in one summariesBatch call', async () => {
    const [counted, speed] = [oid(), oid()]
    const countedJob = rawJob(counted, at('05:00'), null)
    floor.set(counted, { snapshot: countBased(counted), jobs: [countedJob] })
    floor.set(speed, { snapshot: speedBased(speed), jobs: [rawJob(speed, at('07:00'), null)] })

    await loadContexts([shiftRequest(counted), shiftRequest(speed)])

    const batches = callsTo('/internal/v1/historian/summaries:batch')
    expect(batches).toHaveLength(1)
    const items = batches[0]?.body.items as SummaryItemWire[]
    const countedItem = items.find(i => i.tagId === `counter-${counted}`)
    const pairs = (countedItem?.produced ?? []).map(w => `${w.from}/${w.to}`)
    const pair = (from: string, to: string) => `${at(from).toISOString()}/${at(to).toISOString()}`
    // the whole period, each hour, and the running job since its start
    expect(pairs).toEqual(
      expect.arrayContaining([
        pair('06:00', '10:00'),
        pair('06:00', '07:00'),
        pair('07:00', '08:00'),
        pair('08:00', '09:00'),
        pair('09:00', '10:00'),
        pair('05:00', '10:00'),
      ]),
    )
    expect(new Set(pairs).size).toBe(pairs.length)
    const speedItem = items.find(i => i.tagId === `speed-${speed}`)
    expect(speedItem).toMatchObject({ latest: true })
    expect(speedItem?.speed?.map(w => `${w.from}/${w.to}`)).toEqual(
      expect.arrayContaining([pair('07:00', '10:00'), pair('07:00', '08:00')]),
    )
  })

  it('asks telemetry nothing for a pass without a job order in its period, not even the latest speed', async () => {
    const [idle, counted] = [oid(), oid()]
    floor.set(idle, { snapshot: speedBased(idle), jobs: [] })
    floor.set(counted, { snapshot: countBased(counted), jobs: [] })

    const requests = [shiftRequest(idle), shiftRequest(counted)]
    const contexts = await loadContexts(requests)

    expect(callsTo('/internal/v1/historian/summaries:batch')).toHaveLength(0)
    expect(
      computePass(contexts.get(requests[0] as PassRequest) as never, requests[0] as PassRequest)
        .summary.production.speed,
    ).toBeNull()
  })

  it('a failed summaries call fails only the passes that read telemetry', async () => {
    const [running, idle] = [oid(), oid()]
    floor.set(running, {
      snapshot: countBased(running),
      jobs: [rawJob(running, at('05:00'), null)],
    })
    floor.set(idle, { snapshot: countBased(idle), jobs: [] })
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) =>
      new URL(url).pathname === '/internal/v1/historian/summaries:batch'
        ? { ok: false, status: 503, json: async () => ({}) }
        : fetchStub(url, init),
    )
    const requests = [shiftRequest(running), shiftRequest(idle)]

    const contexts = await loadContexts(requests)

    const [reads, readsNothing] = requests as [PassRequest, PassRequest]
    let thrown: unknown = null
    try {
      computePass(contexts.get(reads) as never, reads)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toMatchObject({ statusCode: 503, message: 'error.telemetry_unreachable' })
    expect(computePass(contexts.get(readsNothing) as never, readsNothing).summary.oee?.status).toBe(
      'no_context',
    )
  })

  it('for the OEE alone asks only the windows the OEE of each period reads, and no running job', async () => {
    const [counted, speed] = [oid(), oid()]
    floor.set(counted, {
      snapshot: countBased(counted),
      jobs: [rawJob(counted, at('05:00'), null)],
    })
    floor.set(speed, { snapshot: speedBased(speed), jobs: [rawJob(speed, at('07:00'), null)] })

    await loadContexts([shiftRequest(counted), shiftRequest(speed)], { factorsOnly: true })

    expect(callsTo('/internal/v1/work-center-jobs:batch')).toHaveLength(0)
    const items = callsTo('/internal/v1/historian/summaries:batch')[0]?.body
      .items as SummaryItemWire[]
    const windowsOf = (tagId: string) => {
      const item = items.find(i => i.tagId === tagId)
      return (item?.produced ?? item?.speed ?? []).map(w => `${w.from}/${w.to}`)
    }
    // execution_span: the job window inside the period, nothing per hour, nothing since the start
    expect(windowsOf(`counter-${counted}`)).toEqual([
      `${at('06:00').toISOString()}/${at('10:00').toISOString()}`,
    ])
    expect(windowsOf(`speed-${speed}`)).toEqual([
      `${at('07:00').toISOString()}/${at('10:00').toISOString()}`,
    ])
    expect(items.some(i => i.latest)).toBe(false)
  })

  it('sends the windows of a tag beyond 500 in a further call and attributes every result back', async () => {
    const wc = oid()
    floor.set(wc, { snapshot: countBased(wc), jobs: [rawJob(wc, at('06:00'), null)] })
    // one bucket a minute for ten hours: 600 buckets, more than one call takes for one tag
    const request = shiftRequest(wc, { to: at('16:00'), end: at('16:00'), step: { seconds: 60 } })

    const contexts = await loadContexts([request])

    const batches = callsTo('/internal/v1/historian/summaries:batch')
    expect(batches).toHaveLength(2)
    const sizes = batches.map(b => (b.body.items as SummaryItemWire[])[0]?.produced?.length)
    expect(Math.max(...(sizes as number[]))).toBe(500)
    const { buckets, summary } = computePass(contexts.get(request) as never, request)
    expect(buckets).toHaveLength(600)
    for (const b of buckets ?? []) expect(b.production.byUom.pcs?.good).toBe(COUNTS_PER_MINUTE)
    expect(summary.production.produced).toBe(COUNTS_PER_MINUTE * 600)
  })

  it('reads the stops of all requests with one query per collection', async () => {
    const ids = await seedFloor(50)
    const plannedFind = vi.spyOn(PlannedStop, 'find')
    const unplannedFind = vi.spyOn(UnplannedStop, 'find')

    const requests = ids.map(id => shiftRequest(id))
    const contexts = await loadContexts(requests)

    expect(plannedFind).toHaveBeenCalledTimes(1)
    expect(unplannedFind).toHaveBeenCalledTimes(1)
    for (const request of requests) {
      const ctx = contexts.get(request)
      expect(ctx?.planned.map(s => s.start)).toEqual([at('07:00')])
      expect(ctx?.unplanned.map(s => s.start)).toEqual([at('08:00')])
    }
  })

  it('writes one oee.loaded line with its stage durations, the number of work centers, its weight in work center-days and the heap before and after', async () => {
    const ids = await seedFloor(3)
    const info: MockInstance = vi.spyOn(logger, 'info')

    await loadContexts([
      ...ids.map(id => shiftRequest(id)),
      shiftRequest(ids[0] as string, { step: null }),
    ])

    const lines = logged(info, 'oee.loaded')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      event: 'oee.loaded',
      workCenters: 3,
      passes: 4,
      durationMs: expect.any(Number),
      stages: {
        context: expect.any(Number),
        records: expect.any(Number),
        telemetry: expect.any(Number),
      },
      // Four periods of 06:00 to 10:00, a sixth of a day each
      workCenterDays: 0.67,
      heapUsedMb: { start: expect.any(Number), loaded: expect.any(Number) },
    })
  })

  it("variant 'production' makes no unplanned-stop query", async () => {
    const ids = await seedFloor(3)
    const unplannedFind = vi.spyOn(UnplannedStop, 'find')

    const requests = ids.map(id => shiftRequest(id, { variant: 'production' }))
    const contexts = await loadContexts(requests)

    expect(unplannedFind).not.toHaveBeenCalled()
    for (const request of requests) expect(contexts.get(request)?.unplanned).toEqual([])
  })

  it('two requests for the same work center with different periods each hold their own job windows, stops and telemetry', async () => {
    const wc = oid()
    const ended = rawJob(wc, at('07:00'), at('12:00'))
    const running = rawJob(wc, at('13:00'), null)
    floor.set(wc, { snapshot: countBased(wc), jobs: [ended, running] })
    await PlannedStop.insertMany([
      plannedStop(wc, at('09:00'), at('09:15')),
      plannedStop(wc, at('15:00'), at('15:10')),
    ])
    await UnplannedStop.insertMany([
      unplannedStop(wc, at('10:00'), at('10:05')),
      unplannedStop(wc, at('16:00'), at('16:05')),
    ])
    const previous = shiftRequest(wc, { from: at('06:00'), to: at('14:00'), end: at('14:00') })
    const current = shiftRequest(wc, { from: at('14:00'), to: at('18:00'), end: at('22:00') })

    const contexts = await loadContexts([previous, current])
    const prev = contexts.get(previous)
    const cur = contexts.get(current)

    expect(prev?.jobWindows.map(j => j.jobOrderId)).toEqual([ended._id, running._id])
    expect(cur?.jobWindows.map(j => j.jobOrderId)).toEqual([running._id])
    expect(prev?.planned.map(s => s.start)).toEqual([at('09:00')])
    expect(cur?.planned.map(s => s.start)).toEqual([at('15:00')])
    expect(prev?.unplanned.map(s => s.start)).toEqual([at('10:00')])
    expect(cur?.unplanned.map(s => s.start)).toEqual([at('16:00')])
    // previous: 07:00-12:00 and 13:00-14:00 of job time; current: 14:00-18:00
    expect(computePass(prev as never, previous).summary.production.produced).toBe(
      COUNTS_PER_MINUTE * 360,
    )
    expect(computePass(cur as never, current).summary.production.produced).toBe(
      COUNTS_PER_MINUTE * 240,
    )
    // one item per work center and per job order, as the routes require
    const windowItems = callsTo('/internal/v1/job-order-windows:batch')[0]?.body.items
    expect(windowItems).toEqual([
      { workCenterId: wc, from: at('06:00').toISOString(), to: at('18:00').toISOString() },
    ])
    const recordIds = (
      callsTo('/internal/v1/job-order-records:batch')[0]?.body.items as Array<{
        jobOrderId: string
      }>
    ).map(i => i.jobOrderId)
    expect(recordIds.sort()).toEqual([ended._id, running._id].sort())
  })

  it('[Ruling 24] a zero-length period at a shift first instant asks no job window, which production would refuse, and still reads the running job since its start', async () => {
    const wc = oid()
    floor.set(wc, { snapshot: countBased(wc), jobs: [rawJob(wc, at('08:00'), null)] })
    const request = shiftRequest(wc, { from: at('10:00'), to: at('10:00'), end: at('18:00') })

    const contexts = await loadContexts([request])
    const { production } = computePass(contexts.get(request) as never, request).summary

    expect(callsTo('/internal/v1/job-order-windows:batch')).toEqual([])
    // Two hours of the job before the period, none in it
    expect(production.jobProduced).toBe(COUNTS_PER_MINUTE * 120)
    expect(production.produced).toBe(0)
    // The running job's standard over the rest of the shift
    expect(production.planToEnd).toBe(COUNTS_PER_MINUTE * 480)
  })

  it('a job order whose unit production cannot find logs one warn line and stays in the totals', async () => {
    const wc = oid()
    floor.set(wc, { snapshot: countBased(wc), jobs: [rawJob(wc, at('06:00'), null, null)] })
    const warn: MockInstance = vi.spyOn(logger, 'warn')

    const request = shiftRequest(wc)
    const contexts = await loadContexts([request])

    expect(logged(warn, 'oee.job_unit_missing')).toHaveLength(1)
    const { production } = computePass(contexts.get(request) as never, request).summary
    expect(production.byUom['']?.good).toBe(COUNTS_PER_MINUTE * 240)
  })

  it('a counter-only answer for one tag fails only the passes that read it with error.tag_kind_mismatch, logged once per load with the work center and the tag', async () => {
    const [bad, good] = [oid(), oid()]
    floor.set(bad, { snapshot: countBased(bad), jobs: [rawJob(bad, at('06:00'), null)] })
    floor.set(good, { snapshot: countBased(good), jobs: [rawJob(good, at('06:00'), null)] })
    telemetry = item =>
      item.tagId === `counter-${bad}`
        ? { error: { code: 'historian.counter_only' } }
        : steadyTelemetry(item)
    const warn: MockInstance = vi.spyOn(logger, 'warn')

    const [badRequest, earlierBad, goodRequest] = [
      shiftRequest(bad),
      shiftRequest(bad, { to: at('09:00') }),
      shiftRequest(good),
    ]
    const contexts = await loadContexts([badRequest, earlierBad, goodRequest])

    for (const r of [badRequest, earlierBad]) {
      expect(() => computePass(contexts.get(r) as never, r)).toThrow(
        expect.objectContaining({ statusCode: 409, message: 'error.tag_kind_mismatch' }),
      )
    }
    expect(
      computePass(contexts.get(goodRequest) as never, goodRequest).summary.production.produced,
    ).toBe(COUNTS_PER_MINUTE * 240)
    expect(logged(warn, 'oee.tag_kind_mismatch')).toEqual([
      {
        event: 'oee.tag_kind_mismatch',
        workCenterId: bad,
        tagId: `counter-${bad}`,
        code: 'error.tag_kind_mismatch',
        cause: 'historian.counter_only',
      },
    ])
  })
})

// ── findStopsForOeeBatch ─────────────────────────────────────────────────────

describe('findStopsForOeeBatch', () => {
  const byId = <T extends { _id: string }>(stops: T[]) =>
    [...stops].sort((a, b) => a._id.localeCompare(b._id))

  it('gives each item exactly the stops findStopsForOee gives for it', async () => {
    const [a, b] = [oid(), oid()]
    const micro = (await import('../reason/reason.model.js')).Reason
    const microStop = await micro.findOne({ code: 'MICRO_STOP' })
    await PlannedStop.insertMany([
      plannedStop(a, at('05:00'), at('06:30')),
      plannedStop(a, at('07:00'), at('07:10')),
      plannedStop(a, at('09:50'), at('11:00'), 'active'),
      plannedStop(a, at('12:00'), at('12:30'), 'planned'),
      plannedStop(a, at('08:00'), at('08:30'), 'cancelled'),
      // planned for after `to` but started before it: today's query leaves it out
      { ...plannedStop(a, at('10:30'), at('11:00')), actualStartAt: at('09:40') },
      plannedStop(b, at('06:00'), at('06:20')),
    ])
    await UnplannedStop.insertMany([
      unplannedStop(a, at('05:50'), at('06:10')),
      unplannedStop(a, at('08:00'), at('08:05')),
      unplannedStop(a, at('09:55'), null),
      { ...unplannedStop(a, at('08:10'), at('08:11')), reasonId: microStop?._id },
      unplannedStop(b, at('07:00'), at('07:30')),
    ])
    const items = [
      { workCenterId: a, from: at('06:00'), to: at('10:00') },
      { workCenterId: a, from: at('08:00'), to: at('12:00') },
      { workCenterId: b, from: at('06:00'), to: at('10:00') },
    ]

    const batch = await findStopsForOeeBatch(items)

    expect(batch).toHaveLength(3)
    for (const [i, item] of items.entries()) {
      const single = await findStopsForOee(item)
      expect(byId(batch[i]?.planned ?? [])).toEqual(byId(single.planned))
      expect(byId(batch[i]?.unplanned ?? [])).toEqual(byId(single.unplanned))
      expect(batch[i]?.microStopReasonId).toBe(single.microStopReasonId)
    }
  })

  it('also gives the planned stops on record between to and end', async () => {
    const wc = oid()
    await PlannedStop.insertMany([
      plannedStop(wc, at('09:50'), at('10:20'), 'active'),
      plannedStop(wc, at('12:00'), at('12:30'), 'planned'),
      plannedStop(wc, at('13:30'), at('15:00'), 'planned'),
      plannedStop(wc, at('11:00'), at('11:30'), 'cancelled'),
    ])

    const [result] = await findStopsForOeeBatch([
      { workCenterId: wc, from: at('06:00'), to: at('10:00'), end: at('14:00') },
    ])

    expect(result?.upcoming).toEqual([
      { start: at('10:00'), end: at('10:20') },
      { start: at('12:00'), end: at('12:30') },
      { start: at('13:30'), end: at('14:00') },
    ])
    expect(result?.planned.map(s => s.start)).toEqual([at('09:50')])
  })

  it('reads no unplanned stops for an item that does not ask for them', async () => {
    const wc = oid()
    await UnplannedStop.insertMany([unplannedStop(wc, at('08:00'), at('08:05'))])
    const unplannedFind = vi.spyOn(UnplannedStop, 'find')

    const [result] = await findStopsForOeeBatch([
      { workCenterId: wc, from: at('06:00'), to: at('10:00'), unplanned: false },
    ])

    expect(result?.unplanned).toEqual([])
    expect(unplannedFind).not.toHaveBeenCalled()
  })
})
