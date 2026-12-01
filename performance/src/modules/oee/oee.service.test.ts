import { CustomError } from '@mes/core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// calculate() reads its passes through the pass cache on a real Redis. Performance builds its
// clients from REDIS_URL when their module loads, so Redis starts before the imports below run.
const { redis } = await vi.hoisted(async () => {
  const { startRedisTestContainer } = await import('@mes/testing')
  const redis = await startRedisTestContainer()
  process.env.REDIS_URL = redis.url
  return { redis }
})

import { SYSTEM_IDENTITY } from '../../constants/identity.js'
import * as productionClient from '../../lib/internal-api/production.client.js'
import type { ShiftOccurrence } from '../../lib/internal-api/shift.client.js'
import * as shiftClient from '../../lib/internal-api/shift.client.js'
import * as telemetryClient from '../../lib/internal-api/telemetry.client.js'
import type { WorkCenterSnapshot } from '../../lib/internal-api/work-center.client.js'
import * as workCenterClient from '../../lib/internal-api/work-center.client.js'
import { closeRedis, initRedis, redisClient } from '../../lib/redis.js'
import { withRequestMetrics } from '../../lib/request-metrics.js'
import type { IPerformanceRuntimePolicy } from '../policy/policy.model.js'
import * as policyService from '../policy/policy.service.js'
import * as reasonService from '../reason/reason.service.js'
import * as oeeRepository from './oee.repository.js'
import { getSeries } from './oee.series.js'
import { calculate, calculateOee } from './oee.service.js'
import type { JobWindow, OeeRange } from './oee.types.js'
import * as passCache from './pass.cache.js'
import * as productivityCalc from './productivity.calc.js'
import * as qualityCalc from './quality.calc.js'

// ── Fixtures ──────────────────────────────────────────────────────────────────

const WC_ID = 'aaaaaaaaaaaaaaaaaaaaaaaa'
const PROD_ID = 'cccccccccccccccccccccccc'
const JO_ID = 'bbbbbbbbbbbbbbbbbbbbbbbb'
const TAG_COUNTER = 'tag-counter-id'
const TAG_SPEED = 'tag-speed-id'

const RANGE: OeeRange = {
  from: new Date('2026-01-01T06:00:00.000Z'),
  to: new Date('2026-01-01T18:00:00.000Z'),
}

const MICRO_STOP_OBJ_ID = { toString: () => 'ffffffffffffffffffffffff' } as never

const BASE_WC: WorkCenterSnapshot = {
  _id: WC_ID,
  type: 'machine',
  productivityMode: 'count_based',
  status: 'active',
  tagBindings: {
    runModeTagId: 'tag-run-id',
    productionCounterTagId: TAG_COUNTER,
    speedTagId: TAG_SPEED,
  },
}

const BASE_POLICY: IPerformanceRuntimePolicy = {
  _id: { toString: () => 'policy-id' } as never,
  workCenterId: null,
  runModeDebounceMs: 0,
  microStopThresholdMs: 120_000,
  actualOutputWindowMode: 'execution_span',
  productivityAggregationMode: 'total_ratio',
  allowProductivityOver100: true,
  updatedBy: null,
  createdAt: new Date(),
  updatedAt: new Date(),
}

const BASE_JO = {
  jobOrderId: JO_ID,
  workCenterId: WC_ID,
  productId: PROD_ID,
  start: new Date('2026-01-01T06:00:00.000Z'),
  end: new Date('2026-01-01T18:00:00.000Z'),
}

const BASE_STOPS = {
  planned: [],
  unplanned: [],
  microStopReasonId: 'ffffffffffffffffffffffff',
}

const BASE_STANDARDS: Record<string, unknown[]> = {
  [JO_ID]: [
    {
      _id: 'std1',
      validFrom: new Date('2026-01-01T00:00:00.000Z').toISOString(),
      idealOutputPerMinute: 10,
      counterMultiplier: 1,
      idealSpeed: null,
    },
  ],
}

const BASE_RECORDS = {
  quantityAdjustmentsByJobOrderId: {},
  scrapEntriesByJobOrderId: {},
}

// ── Stubs of the batch reads ──────────────────────────────────────────────────

// Production answers these job windows for the work center
function jobWindows(jobs: JobWindow[]) {
  vi.mocked(productionClient.findJobWindowsBatch).mockImplementation(async items =>
    Object.fromEntries(items.map(i => [i.workCenterId, jobs.map(j => ({ ...j, uom: 'pcs' }))])),
  )
}

// The stop collections hold these stops for every item
function stops(found: oeeRepository.FindStopsResult) {
  vi.mocked(oeeRepository.findStopsForOeeBatch).mockImplementation(async items =>
    items.map(() => ({ ...found, upcoming: [] })),
  )
}

type Window = { from: Date; to: Date }
type ProducedFixture = Array<{ from: string; to: string; value: number }>

// Telemetry answers each asked window: a produced or speed window per asked window, in order
function telemetry(answers: {
  produced?: (w: Window) => { value: number }
  speed?: (w: Window) => { valueArea: number }
}) {
  vi.mocked(telemetryClient.summariesBatch).mockImplementation(async items =>
    Object.fromEntries(
      items.map(item => [
        item.tagId,
        {
          ...(item.produced && answers.produced
            ? {
                produced: {
                  windows: item.produced.map(w => ({
                    from: w.from.toISOString(),
                    to: w.to.toISOString(),
                    qualityFlags: [],
                    ...(answers.produced as NonNullable<typeof answers.produced>)(w),
                  })),
                  total: 0,
                },
              }
            : {}),
          ...(item.speed && answers.speed
            ? {
                speed: {
                  windows: item.speed.map(w => ({
                    from: w.from.toISOString(),
                    to: w.to.toISOString(),
                    durationMs: 0,
                    timeWeightedAverage: 0,
                    sampleCount: 0,
                    ...(answers.speed as NonNullable<typeof answers.speed>)(w),
                  })),
                  total: { durationMs: 0, timeWeightedAverage: 0, valueArea: 0 },
                },
              }
            : {}),
        },
      ]),
    ),
  )
}

// The value of the fixture window equal to the asked one; an asked window the fixture does not
// hold fails the test
const fromFixture = (fixture: ProducedFixture) => (w: Window) => {
  const match = fixture.find(f => f.from === w.from.toISOString() && f.to === w.to.toISOString())
  if (!match) throw new Error(`no fixture window ${w.from.toISOString()}/${w.to.toISOString()}`)
  return { value: match.value }
}

const summaryItems = (call = 0) => vi.mocked(telemetryClient.summariesBatch).mock.calls[call][0]

const isWholeJob = (w: Window) =>
  w.from.getTime() === BASE_JO.start.getTime() && w.to.getTime() === BASE_JO.end.getTime()

// ── Setup ─────────────────────────────────────────────────────────────────────

beforeAll(async () => {
  await initRedis()
})

afterAll(async () => {
  await closeRedis()
  await redis.stop()
})

beforeEach(async () => {
  await redisClient.flushall()
})

beforeEach(() => {
  vi.spyOn(workCenterClient, 'getById').mockResolvedValue(BASE_WC)
  // The batch snapshot read answers what getById's fixture holds for each id
  vi.spyOn(workCenterClient, 'getWorkCentersByIds').mockImplementation(async ids =>
    Object.fromEntries(
      await Promise.all(ids.map(async id => [id, await workCenterClient.getById(id)] as const)),
    ),
  )
  vi.spyOn(policyService, 'resolveForWorkCenter').mockResolvedValue(BASE_POLICY)
  vi.spyOn(reasonService, 'getSystemReasonIdByCode').mockResolvedValue(MICRO_STOP_OBJ_ID)
  vi.spyOn(reasonService, 'findIds').mockResolvedValue(new Set())
  vi.spyOn(reasonService, 'findExistingIds').mockResolvedValue(new Set())
  vi.spyOn(productionClient, 'findJobWindowsBatch')
  jobWindows([BASE_JO])
  vi.spyOn(productionClient, 'findWorkCenterJobs').mockResolvedValue({})
  vi.spyOn(oeeRepository, 'findStopsForOeeBatch')
  stops(BASE_STOPS)
  vi.spyOn(productionClient, 'findProductStandardTimelinesBatch').mockResolvedValue(
    BASE_STANDARDS as never,
  )
  vi.spyOn(productionClient, 'findJobOrderRecordsBatch').mockResolvedValue(BASE_RECORDS)
  vi.spyOn(telemetryClient, 'summariesBatch')
  telemetry({
    produced: fromFixture([
      { from: '2026-01-01T06:00:00.000Z', to: '2026-01-01T18:00:00.000Z', value: 7200 },
    ]),
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('calculateOee — stage orchestration', () => {
  it('Stage 1 reads each source once (microStopReasonId resolved once inside repository)', async () => {
    await calculateOee({ workCenterId: WC_ID, range: RANGE })

    expect(workCenterClient.getWorkCentersByIds).toHaveBeenCalledOnce()
    expect(policyService.resolveForWorkCenter).toHaveBeenCalledOnce()
    // getSystemReasonIdByCode must NOT be called from the service — only from inside the repo
    expect(reasonService.getSystemReasonIdByCode).not.toHaveBeenCalled()
    expect(reasonService.findIds).toHaveBeenCalledOnce()
    expect(productionClient.findJobWindowsBatch).toHaveBeenCalledOnce()
    // The OEE reads no running job
    expect(productionClient.findWorkCenterJobs).not.toHaveBeenCalled()
    expect(oeeRepository.findStopsForOeeBatch).toHaveBeenCalledOnce()
    expect(vi.mocked(oeeRepository.findStopsForOeeBatch).mock.calls[0][0]).toEqual([
      { workCenterId: WC_ID, from: RANGE.from, to: RANGE.to, end: RANGE.to, unplanned: true },
    ])
  })

  it('Stage 3 runs only after job orders are known (standards + records called with JO ids)', async () => {
    await calculateOee({ workCenterId: WC_ID, range: RANGE })

    expect(productionClient.findProductStandardTimelinesBatch).toHaveBeenCalledOnce()
    expect(productionClient.findJobOrderRecordsBatch).toHaveBeenCalledOnce()

    const standardsCall = vi.mocked(productionClient.findProductStandardTimelinesBatch).mock
      .calls[0][0]
    expect(standardsCall[0].jobOrderId).toBe(JO_ID)
  })

  it('virtual work center throws 400 (handled by calculate() public API)', async () => {
    vi.mocked(workCenterClient.getById).mockResolvedValue({
      ...BASE_WC,
      type: 'virtual',
    })

    await expect(calculateOee({ workCenterId: WC_ID, range: RANGE })).rejects.toMatchObject({
      statusCode: 400,
    })

    // Stage 3 must NOT have been called for virtual WC
    expect(productionClient.findProductStandardTimelinesBatch).not.toHaveBeenCalled()
  })

  it('no job orders short-circuits without calling telemetry or standards', async () => {
    jobWindows([])

    const result = await calculateOee({ workCenterId: WC_ID, range: RANGE })

    expect(productionClient.findProductStandardTimelinesBatch).not.toHaveBeenCalled()
    expect(productionClient.findJobOrderRecordsBatch).not.toHaveBeenCalled()
    expect(telemetryClient.summariesBatch).not.toHaveBeenCalled()

    expect(result.availability.status).toBe('no_context')
    expect(result.productivity.status).toBe('no_context')
  })

  it('with 20 JOs makes max 1 telemetry call for count_based (batched per tag)', async () => {
    const twentyJos = Array.from({ length: 20 }, (_, i) => ({
      jobOrderId: `jo${i.toString().padStart(22, '0')}`,
      workCenterId: WC_ID,
      productId: PROD_ID,
      start: new Date('2026-01-01T06:00:00.000Z'),
      end: new Date('2026-01-01T18:00:00.000Z'),
    }))

    const standards: Record<string, unknown[]> = {}
    for (const jo of twentyJos) {
      standards[jo.jobOrderId] = [
        {
          _id: 'std1',
          validFrom: new Date('2026-01-01T00:00:00.000Z').toISOString(),
          idealOutputPerMinute: 10,
          counterMultiplier: 1,
          idealSpeed: null,
        },
      ]
    }

    jobWindows(twentyJos)
    vi.mocked(productionClient.findProductStandardTimelinesBatch).mockResolvedValue(
      standards as never,
    )
    vi.mocked(productionClient.findJobOrderRecordsBatch).mockResolvedValue(BASE_RECORDS)

    await calculateOee({ workCenterId: WC_ID, range: RANGE })

    // count_based: only 1 telemetry call, one item for the counter tag (all windows batched)
    expect(telemetryClient.summariesBatch).toHaveBeenCalledTimes(1)
    expect(summaryItems()).toHaveLength(1)
    expect(summaryItems()[0]).toMatchObject({ tagId: TAG_COUNTER, produced: expect.any(Array) })
    expect(summaryItems()[0].speed).toBeUndefined()

    // Max 2 production batch calls (standards + records)
    expect(productionClient.findProductStandardTimelinesBatch).toHaveBeenCalledTimes(1)
    expect(productionClient.findJobOrderRecordsBatch).toHaveBeenCalledTimes(1)
  })

  it('non-overlapping windows contract: windows passed to summariesBatch are non-overlapping', async () => {
    const { isNonOverlapping } = await import('./_test-utils.js')

    await calculateOee({ workCenterId: WC_ID, range: RANGE })

    const calls = vi.mocked(telemetryClient.summariesBatch).mock.calls
    expect(calls.length).toBeGreaterThan(0)
    const windows = summaryItems()[0].produced
    expect(isNonOverlapping(windows as never)).toBe(true)
  })

  it('quality map isolation: scrap for JO-B does not leak into JO-A quality calc', async () => {
    const JO_A = 'aaaaaaaaaaaaaaaaaaaaaaab'
    const JO_B = 'aaaaaaaaaaaaaaaaaaaaaaac'

    const twoJos = [
      {
        jobOrderId: JO_A,
        workCenterId: WC_ID,
        productId: PROD_ID,
        start: new Date('2026-01-01T06:00:00.000Z'),
        end: new Date('2026-01-01T12:00:00.000Z'),
      },
      {
        jobOrderId: JO_B,
        workCenterId: WC_ID,
        productId: PROD_ID,
        start: new Date('2026-01-01T12:00:00.000Z'),
        end: new Date('2026-01-01T18:00:00.000Z'),
      },
    ]

    const standards: Record<string, unknown[]> = {}
    for (const jo of twoJos) {
      standards[jo.jobOrderId] = [
        {
          _id: 'std1',
          validFrom: new Date('2026-01-01T00:00:00.000Z').toISOString(),
          idealOutputPerMinute: 10,
          counterMultiplier: 1,
          idealSpeed: null,
        },
      ]
    }

    jobWindows(twoJos)
    vi.mocked(productionClient.findProductStandardTimelinesBatch).mockResolvedValue(
      standards as never,
    )

    const joAScrap: never[] = []
    const joBScrap = [
      {
        _id: 'scrap-b-1',
        amount: 9999,
        reasonId: null,
        startTime: new Date('2026-01-01T12:00:00.000Z'),
        endTime: new Date('2026-01-01T18:00:00.000Z'),
      },
    ]
    vi.mocked(productionClient.findJobOrderRecordsBatch).mockResolvedValue({
      quantityAdjustmentsByJobOrderId: {},
      scrapEntriesByJobOrderId: {
        [JO_A]: joAScrap,
        // JO-B has a large scrap entry that would push JO-A's good below total if leaked
        [JO_B]: joBScrap,
      },
    })

    telemetry({
      produced: fromFixture([
        { from: '2026-01-01T06:00:00.000Z', to: '2026-01-01T12:00:00.000Z', value: 100 },
        { from: '2026-01-01T12:00:00.000Z', to: '2026-01-01T18:00:00.000Z', value: 100 },
      ]),
    })

    const calculateQualitySpy = vi.spyOn(qualityCalc, 'calculateQuality')

    await calculateOee({ workCenterId: WC_ID, range: RANGE })

    expect(calculateQualitySpy).toHaveBeenCalledOnce()
    const callArg = calculateQualitySpy.mock.calls[0][0]

    // JO-A entry must have zero scrap entries; JO-B's scrap must not bleed into JO-A's slot
    const joAEntry = callArg.scrapEntriesByJobOrder.find(
      e => e.clippedJobOrderWindow.start.getTime() === twoJos[0].start.getTime(),
    )
    const joBEntry = callArg.scrapEntriesByJobOrder.find(
      e => e.clippedJobOrderWindow.start.getTime() === twoJos[1].start.getTime(),
    )

    expect(joAEntry).toBeDefined()
    expect(joAEntry!.entries).toHaveLength(0)

    expect(joBEntry).toBeDefined()
    expect(joBEntry!.entries).toHaveLength(1)
    expect(joBEntry!.entries[0].amount).toBe(9999)
  })

  it('net_run_segments: windows the productivity measurement reads are non-overlapping when stop splits JO', async () => {
    const { isNonOverlapping } = await import('./_test-utils.js')

    // 12-hour JO with a 2-hour planned stop in the middle → two run segments
    const stopStart = new Date('2026-01-01T10:00:00.000Z')
    const stopEnd = new Date('2026-01-01T12:00:00.000Z')

    vi.mocked(policyService.resolveForWorkCenter).mockResolvedValue({
      ...BASE_POLICY,
      actualOutputWindowMode: 'net_run_segments',
    })

    stops({
      planned: [
        {
          _id: 'stop1',
          workCenterId: WC_ID,
          reasonId: 'reason1',
          source: 'planned',
          start: stopStart,
          end: stopEnd,
        },
      ],
      unplanned: [],
      microStopReasonId: 'ffffffffffffffffffffffff',
    })
    // Telemetry knows the fixture's 06:00-18:00 count; the run segments read nothing from it
    telemetry({ produced: w => ({ value: isWholeJob(w) ? 7200 : 0 }) })
    const calculateProductivitySpy = vi.spyOn(productivityCalc, 'calculateProductivity')

    await calculateOee({ workCenterId: WC_ID, range: RANGE })

    const calls = vi.mocked(telemetryClient.summariesBatch).mock.calls
    expect(calls.length).toBeGreaterThan(0)
    const measured = calculateProductivitySpy.mock.calls[0][0].producedSummaryByTagId[TAG_COUNTER]
    const windows = measured.windows.map(w => ({ from: new Date(w.from), to: new Date(w.to) }))
    // Every window it reads was asked of telemetry
    expect(summaryItems()[0].produced).toEqual(expect.arrayContaining(windows))
    // Must produce at least 2 sub-windows (before and after the stop)
    expect(windows.length).toBeGreaterThanOrEqual(2)
    // All must be non-overlapping
    expect(isNonOverlapping(windows as never)).toBe(true)
    // Each window's end <= next window's start
    const sorted = [...windows].sort(
      (a, b) => new Date(a.from).getTime() - new Date(b.from).getTime(),
    )
    for (let i = 1; i < sorted.length; i++) {
      expect(new Date(sorted[i].from).getTime()).toBeGreaterThanOrEqual(
        new Date(sorted[i - 1].to).getTime(),
      )
    }
  })

  it('net_run_segments: gross produced for quality uses full JO window (extra telemetry window), not run-segment windows', async () => {
    // JO: 06:00–18:00 (720 min). Planned non-effective stop: 10:00–12:00 (120 min).
    // Run segments: 06:00–10:00 (240 min) + 12:00–18:00 (360 min) = 600 min.
    // Telemetry reports 100 units/min uniformly throughout.
    //   Productivity windows (run segments): 600 min × 100 = 60 000 units
    //   Quality window (full JO window): 720 min × 100 = 72 000 units gross
    // Without fix: grossProducedAcrossExecution would be derived from productivity.actualOutput
    //   (which is over run-segment windows) → under-counts by 12 000.
    // With fix: the same summariesBatch call also asks the full JO window, which returns 72 000.

    const stopStart = new Date('2026-01-01T10:00:00.000Z')
    const stopEnd = new Date('2026-01-01T12:00:00.000Z')

    vi.mocked(policyService.resolveForWorkCenter).mockResolvedValue({
      ...BASE_POLICY,
      actualOutputWindowMode: 'net_run_segments',
    })

    stops({
      planned: [
        {
          _id: 'stop1',
          workCenterId: WC_ID,
          reasonId: 'reason1',
          source: 'planned',
          start: stopStart,
          end: stopEnd,
        },
      ],
      unplanned: [],
      microStopReasonId: 'ffffffffffffffffffffffff',
    })

    vi.mocked(productionClient.findJobOrderRecordsBatch).mockResolvedValue({
      quantityAdjustmentsByJobOrderId: {},
      scrapEntriesByJobOrderId: {},
    })

    // Run-segment windows (productivity): each value=30 000, total=60 000
    // Full JO window (quality): value=72 000
    telemetry({ produced: w => ({ value: isWholeJob(w) ? 72_000 : 30_000 }) })

    const result = await calculateOee({ workCenterId: WC_ID, range: RANGE })

    // One summariesBatch call, whose counter item asks both the run segments and the full JO window
    expect(telemetryClient.summariesBatch).toHaveBeenCalledTimes(1)
    const asked = summaryItems()[0].produced
    expect(asked).toContainEqual({ from: RANGE.from, to: stopStart })
    expect(asked).toContainEqual({ from: stopEnd, to: RANGE.to })
    expect(asked).toContainEqual({
      from: new Date('2026-01-01T06:00:00.000Z'),
      to: new Date('2026-01-01T18:00:00.000Z'),
    })

    // gross produced must be 72 000 (from full JO window), not 60 000 (from run segments)
    // total = grossProduced + quantityAdjustment = 72 000 + 0 = 72 000
    expect(result.quality.total).toBe(72_000)
  })

  it('net_run_segments speed_based: gross produced for quality uses full JO window (extra speed window)', async () => {
    // Same scenario as above but speed_based mode.
    const stopStart = new Date('2026-01-01T10:00:00.000Z')
    const stopEnd = new Date('2026-01-01T12:00:00.000Z')

    vi.mocked(workCenterClient.getById).mockResolvedValue({
      ...BASE_WC,
      productivityMode: 'speed_based',
    })

    vi.mocked(policyService.resolveForWorkCenter).mockResolvedValue({
      ...BASE_POLICY,
      actualOutputWindowMode: 'net_run_segments',
    })

    stops({
      planned: [
        {
          _id: 'stop1',
          workCenterId: WC_ID,
          reasonId: 'reason1',
          source: 'planned',
          start: stopStart,
          end: stopEnd,
        },
      ],
      unplanned: [],
      microStopReasonId: 'ffffffffffffffffffffffff',
    })

    vi.mocked(productionClient.findJobOrderRecordsBatch).mockResolvedValue({
      quantityAdjustmentsByJobOrderId: {},
      scrapEntriesByJobOrderId: {},
    })

    // speed_based requires idealSpeed; pick idealSpeed=idealOutputPerMinute=10 so the
    // ratio model (idealOpm / idealSpeed)*(valueArea / 60000) reduces to valueArea/60000.
    vi.mocked(productionClient.findProductStandardTimelinesBatch).mockResolvedValue({
      [JO_ID]: [
        {
          _id: 'std1',
          validFrom: new Date('2026-01-01T00:00:00.000Z').toISOString(),
          idealOutputPerMinute: 10,
          counterMultiplier: 1,
          idealSpeed: 10,
        },
      ],
    } as never)

    // valueArea is unit×ms; with idealSpeed=idealOutputPerMinute, output = valueArea / 60000.
    // To yield 60 000 output units from two run-segment windows (each 30 000 output units):
    // valueArea per window = 30 000 * 60 000 = 1 800 000 000.
    // To yield 72 000 output from the full JO window: valueArea = 72 000 * 60 000 = 4 320 000 000.
    // Run-segment windows (productivity): valueArea 1 800 000 000 each
    // Full JO window (quality, 720 min × 100/min × 60000 ms/min): valueArea 4 320 000 000
    telemetry({
      speed: w => ({ valueArea: isWholeJob(w) ? 4_320_000_000 : 1_800_000_000 }),
    })

    const result = await calculateOee({ workCenterId: WC_ID, range: RANGE })

    // One summariesBatch call, whose speed item asks the run segments and the full JO window
    expect(telemetryClient.summariesBatch).toHaveBeenCalledTimes(1)
    const [item] = summaryItems()
    expect(item.tagId).toBe(TAG_SPEED)
    expect(item.produced).toBeUndefined()
    expect(item.speed?.filter(isWholeJob)).toHaveLength(1)

    expect(result.quality.total).toBe(72_000)
  })

  it('execution_span: no extra telemetry window for quality (gross produced reused from productivity)', async () => {
    // execution_span: actualOutputWindows === jobOrderWindows → no extra window needed.
    vi.mocked(policyService.resolveForWorkCenter).mockResolvedValue({
      ...BASE_POLICY,
      actualOutputWindowMode: 'execution_span',
    })

    await calculateOee({ workCenterId: WC_ID, range: RANGE })

    // One summariesBatch call asking only the job window (productivity); quality reuses the result
    expect(telemetryClient.summariesBatch).toHaveBeenCalledTimes(1)
    expect(summaryItems()[0].produced).toEqual([{ from: RANGE.from, to: RANGE.to }])
  })
})

describe('calculate — nested virtual quality propagation', () => {
  const WC_TOP = 'eeeeeeeeeeeeeeeeeeeeeeee'
  const WC_MID = 'ffffffffffffffffffffffff'

  it('bubbles quality not_calculable from a child virtual WC up through the parent virtual', async () => {
    vi.mocked(workCenterClient.getById).mockImplementation(async (id: string) => {
      if (id === WC_TOP) {
        return {
          ...BASE_WC,
          _id: WC_TOP,
          type: 'virtual',
          metricComposition: {
            availability: {
              rule: 'primary_work_center',
              contributors: [{ workCenterId: WC_MID, weight: null }],
            },
            productivity: {
              rule: 'primary_work_center',
              contributors: [{ workCenterId: WC_MID, weight: null }],
            },
            quality: {
              rule: 'primary_work_center',
              contributors: [{ workCenterId: WC_MID, weight: null }],
            },
          },
        } as never
      }
      if (id === WC_MID) {
        // virtual but no metricComposition → calculateVirtualOee returns all-not_calculable
        return {
          ...BASE_WC,
          _id: WC_MID,
          type: 'virtual',
        } as never
      }
      return null
    })

    const result = await calculate({
      workCenterId: WC_TOP,
      from: RANGE.from,
      to: RANGE.to,
      userId: SYSTEM_IDENTITY,
    })

    expect(result.quality.status).toBe('not_calculable')
    expect(result.availability.status).toBe('not_calculable')
    expect(result.productivity.status).toBe('not_calculable')
    expect(result.oee.status).toBe('not_calculable')
  })
})

// ── Unrounded ratios and figures ──────────────────────────────────────────────

const minutesOf = (w: Window) => (w.to.getTime() - w.from.getTime()) / 60_000

describe('calculate — ratios and figures', () => {
  // A job order of 4 h 24 min with a 22-minute breakdown: it ran 4 h 02 min of 4 h 24 min, at its
  // ideal rate of 10 a minute
  const FROM = new Date('2026-01-01T06:00:00.000Z')
  const TO = new Date('2026-01-01T10:24:00.000Z')

  beforeEach(() => {
    jobWindows([{ ...BASE_JO, start: FROM, end: TO }])
    stops({
      planned: [],
      unplanned: [
        {
          _id: 'stop1',
          workCenterId: WC_ID,
          reasonId: null,
          source: 'unplanned',
          start: new Date('2026-01-01T08:00:00.000Z'),
          end: new Date('2026-01-01T08:22:00.000Z'),
        },
      ],
      microStopReasonId: 'ffffffffffffffffffffffff',
    })
    telemetry({ produced: w => ({ value: 10 * minutesOf(w) }) })
  })

  it('an availability of 4 h 02 min of 4 h 24 min → ratio 0.9167, not the rounded 92, with plannedMs 15,840,000 and runMs 14,520,000', async () => {
    const result = await calculate({
      workCenterId: WC_ID,
      from: FROM,
      to: TO,
      userId: SYSTEM_IDENTITY,
    })

    expect(result.availability.percentage).toBe(92)
    expect(result.availability.ratio).toBeCloseTo(0.9167, 4)
    expect(result.availability.ratio).not.toBe(0.92)
    expect(result.availability.figures).toEqual({
      plannedMs: 15_840_000,
      runMs: 14_520_000,
      downtimeMs: 1_320_000,
      excludedStopMs: 0,
    })
  })

  it('every answer carries each factor unrounded ratio and its figures beside the existing fields, with no flag', async () => {
    const result = await calculate({
      workCenterId: WC_ID,
      from: FROM,
      to: TO,
      userId: SYSTEM_IDENTITY,
    })

    expect(result).toEqual({
      workCenterId: WC_ID,
      range: { from: FROM.toISOString(), to: TO.toISOString() },
      availability: {
        percentage: 92,
        status: 'ok',
        diagnostics: [],
        ratio: 242 / 264,
        figures: expect.any(Object),
      },
      productivity: {
        percentage: 100,
        status: 'ok',
        diagnostics: [],
        ratio: 1,
        figures: {
          actualOutput: 2640,
          idealOutput: 2640,
          jobs: [
            {
              jobOrderId: JO_ID,
              runMs: 14_520_000,
              ratio: 1,
              actualOutput: 2640,
              idealOutput: 2640,
            },
          ],
        },
      },
      quality: {
        percentage: 100,
        status: 'ok',
        diagnostics: [],
        ratio: 1,
        figures: { total: 2640, good: 2640, oeeScrap: 0, excludedScrap: 0 },
      },
      oee: { percentage: 92, status: 'ok', diagnostics: [], ratio: 242 / 264 },
      diagnostics: [],
    })
  })
})

// ── Named ranges ──────────────────────────────────────────────────────────────

const shift = (startedAt: string, endsAt: string, name = 'Morning'): ShiftOccurrence => ({
  shiftId: 'ffffffffffffffffffffffff',
  name,
  startedAt: new Date(startedAt),
  endsAt: new Date(endsAt),
})

const NOW = new Date('2026-01-01T10:42:11.000Z')
const NOW_FLOORED = '2026-01-01T10:42:00.000Z'
const noContext = { status: 'no_context' }

describe('calculate — named ranges', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    telemetry({ produced: w => ({ value: 10 * minutesOf(w) }) })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('range=currentShift goes through getPasses with detail; a second identical request within 30 s computes no pass', async () => {
    vi.spyOn(shiftClient, 'getShifts').mockResolvedValue({
      [WC_ID]: {
        current: shift('2026-01-01T06:00:00.000Z', '2026-01-01T14:00:00.000Z'),
        previous: null,
      },
    })
    const passes = vi.spyOn(passCache, 'getPasses')

    const first = await withRequestMetrics(() =>
      calculate({ workCenterId: WC_ID, range: 'currentShift', userId: SYSTEM_IDENTITY }),
    )
    vi.setSystemTime(new Date('2026-01-01T10:42:29.000Z'))
    const second = await withRequestMetrics(() =>
      calculate({ workCenterId: WC_ID, range: 'currentShift', userId: SYSTEM_IDENTITY }),
    )

    expect(passes).toHaveBeenCalledTimes(2)
    expect(passes.mock.calls[0]).toEqual([
      [
        {
          workCenterId: WC_ID,
          from: new Date('2026-01-01T06:00:00.000Z'),
          to: new Date(NOW_FLOORED),
          end: new Date('2026-01-01T14:00:00.000Z'),
          step: 'hour',
          variant: 'full',
        },
      ],
      ['detail'],
    ])
    expect(first.metrics.passes).toBe(1)
    expect(second.metrics.passes).toBe(0)
    expect(first.result).toMatchObject({
      range: { from: '2026-01-01T06:00:00.000Z', to: NOW_FLOORED },
      oee: { status: 'ok' },
    })
    expect(second.result).toEqual(first.result)
  })

  it('[HIGH] range=currentShift with no shift running now → range null and every status no_context', async () => {
    vi.spyOn(shiftClient, 'getShifts').mockResolvedValue({
      [WC_ID]: {
        current: null,
        previous: shift('2025-12-31T22:00:00.000Z', '2026-01-01T06:00:00.000Z'),
      },
    })
    const passes = vi.spyOn(passCache, 'getPasses')

    const result = await calculate({
      workCenterId: WC_ID,
      range: 'currentShift',
      userId: SYSTEM_IDENTITY,
    })

    expect(result).toMatchObject({
      workCenterId: WC_ID,
      range: null,
      availability: noContext,
      productivity: noContext,
      quality: noContext,
      oee: noContext,
    })
    expect(passes.mock.calls[0]?.[0]).toEqual([])
  })

  it('range=previousShift for a work center whose calendars hold no earlier shift → the same no_context answer', async () => {
    vi.spyOn(shiftClient, 'getShifts').mockResolvedValue({
      [WC_ID]: {
        current: shift('2026-01-01T06:00:00.000Z', '2026-01-01T14:00:00.000Z'),
        previous: null,
      },
    })

    const result = await calculate({
      workCenterId: WC_ID,
      range: 'previousShift',
      userId: SYSTEM_IDENTITY,
    })

    expect(result).toMatchObject({
      range: null,
      availability: noContext,
      productivity: noContext,
      quality: noContext,
      oee: noContext,
    })
  })

  it('[HIGH] the series for currentShift with no shift running now → a no_context total and no buckets', async () => {
    vi.spyOn(shiftClient, 'getShifts').mockResolvedValue({
      [WC_ID]: { current: null, previous: null },
    })

    const series = await getSeries({
      workCenterId: WC_ID,
      range: 'currentShift',
      userId: SYSTEM_IDENTITY,
    })

    expect(series).toEqual({
      workCenterId: WC_ID,
      step: 'hour',
      total: expect.objectContaining({
        range: null,
        availability: expect.objectContaining(noContext),
        productivity: expect.objectContaining(noContext),
        quality: expect.objectContaining(noContext),
        oee: expect.objectContaining(noContext),
      }),
      buckets: [],
    })
  })

  describe('a virtual work center', () => {
    const WC_LINE = 'dddddddddddddddddddddddd'
    const WC_A = 'aaaaaaaaaaaaaaaaaaaaaaa1'
    const WC_B = 'aaaaaaaaaaaaaaaaaaaaaaa2'
    const average = {
      rule: 'average',
      contributors: [
        { workCenterId: WC_A, weight: null },
        { workCenterId: WC_B, weight: null },
      ],
    }

    beforeEach(() => {
      vi.mocked(workCenterClient.getById).mockImplementation(async (id: string) =>
        id === WC_LINE
          ? {
              ...BASE_WC,
              _id: WC_LINE,
              type: 'virtual',
              metricComposition: {
                availability: average,
                productivity: average,
                quality: average,
              },
            }
          : { ...BASE_WC, _id: id },
      )
    })

    it('with currentShift calculates each contributor over its own current shift (Decision 14)', async () => {
      vi.spyOn(shiftClient, 'getShifts').mockResolvedValue({
        [WC_A]: {
          current: shift('2026-01-01T06:00:00.000Z', '2026-01-01T14:00:00.000Z'),
          previous: null,
        },
        [WC_B]: {
          current: shift('2026-01-01T07:00:00.000Z', '2026-01-01T19:00:00.000Z', 'Day'),
          previous: null,
        },
      })
      const passes = vi.spyOn(passCache, 'getPasses')

      const result = await calculate({
        workCenterId: WC_LINE,
        range: 'currentShift',
        userId: SYSTEM_IDENTITY,
      })

      expect(passes).toHaveBeenCalledOnce()
      expect(passes.mock.calls[0]?.[0]).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            workCenterId: WC_A,
            from: new Date('2026-01-01T06:00:00.000Z'),
            to: new Date(NOW_FLOORED),
            step: 'hour',
          }),
          expect.objectContaining({
            workCenterId: WC_B,
            from: new Date('2026-01-01T07:00:00.000Z'),
            to: new Date(NOW_FLOORED),
            step: 'hour',
          }),
        ]),
      )
      expect(result).toMatchObject({
        workCenterId: WC_LINE,
        range: { from: '2026-01-01T06:00:00.000Z', to: NOW_FLOORED },
        availability: { status: 'ok', figures: null },
      })
    })

    it('with previousShift calculates each contributor over its own previous shift (Decision 14)', async () => {
      vi.spyOn(shiftClient, 'getShifts').mockResolvedValue({
        [WC_A]: {
          current: shift('2026-01-01T06:00:00.000Z', '2026-01-01T14:00:00.000Z'),
          previous: shift('2025-12-31T22:00:00.000Z', '2026-01-01T06:00:00.000Z', 'Night'),
        },
        [WC_B]: {
          current: shift('2026-01-01T07:00:00.000Z', '2026-01-01T19:00:00.000Z', 'Day'),
          previous: shift('2025-12-31T19:00:00.000Z', '2026-01-01T07:00:00.000Z', 'Night'),
        },
      })
      const passes = vi.spyOn(passCache, 'getPasses')

      const result = await calculate({
        workCenterId: WC_LINE,
        range: 'previousShift',
        userId: SYSTEM_IDENTITY,
      })

      expect(passes.mock.calls[0]?.[0]).toEqual(
        expect.arrayContaining([
          {
            workCenterId: WC_A,
            from: new Date('2025-12-31T22:00:00.000Z'),
            to: new Date('2026-01-01T06:00:00.000Z'),
            end: new Date('2026-01-01T06:00:00.000Z'),
            step: null,
            variant: 'full',
            // Kept until each one's current shift ends
            keepUntil: new Date('2026-01-01T14:00:00.000Z'),
          },
          {
            workCenterId: WC_B,
            from: new Date('2025-12-31T19:00:00.000Z'),
            to: new Date('2026-01-01T07:00:00.000Z'),
            end: new Date('2026-01-01T07:00:00.000Z'),
            step: null,
            variant: 'full',
            keepUntil: new Date('2026-01-01T19:00:00.000Z'),
          },
        ]),
      )
      expect(result.range).toEqual({
        from: '2025-12-31T19:00:00.000Z',
        to: '2026-01-01T07:00:00.000Z',
      })
    })
  })

  // A virtual work center created before its composition is configured has no physical
  // contributor, so no pass: its answer keeps the range asked, as it always did
  describe('a virtual work center without a physical contributor', () => {
    const WC_EMPTY = 'dddddddddddddddddddddddf'
    const FROM = '2026-01-01T06:00:00.000Z'
    const TO = '2026-01-01T07:00:00.000Z'
    const notCalculable = { status: 'not_calculable' }
    // Plant midnight in Istanbul (UTC+3) to now floored to 30 s
    const TODAY = { from: '2025-12-31T21:00:00.000Z', to: NOW_FLOORED }

    const virtual = (metricComposition?: unknown) =>
      vi
        .mocked(workCenterClient.getById)
        .mockImplementation(async (id: string) =>
          id === WC_EMPTY
            ? { ...BASE_WC, _id: WC_EMPTY, type: 'virtual', metricComposition }
            : null,
        )
    const none = { rule: 'average', contributors: [] }

    it.each([
      ['from/to', { from: new Date(FROM), to: new Date(TO) }, { from: FROM, to: TO }],
      ['today', { range: 'today' as const }, TODAY],
    ])('without a composition answers the range asked (%s), every status not_calculable', async (_name, period, range) => {
      virtual()

      const result = await calculate({
        workCenterId: WC_EMPTY,
        userId: SYSTEM_IDENTITY,
        ...period,
      })

      expect(result).toMatchObject({
        workCenterId: WC_EMPTY,
        range,
        availability: notCalculable,
        productivity: notCalculable,
        quality: notCalculable,
        oee: notCalculable,
      })
    })

    it.each([
      ['from/to', { from: new Date(FROM), to: new Date(TO) }, { from: FROM, to: TO }],
      ['today', { range: 'today' as const }, TODAY],
    ])('with empty contributor lists answers the range asked (%s), every status no_context', async (_name, period, range) => {
      virtual({ availability: none, productivity: none, quality: none })

      const result = await calculate({
        workCenterId: WC_EMPTY,
        userId: SYSTEM_IDENTITY,
        ...period,
      })

      expect(result).toMatchObject({
        range,
        availability: noContext,
        productivity: noContext,
        quality: noContext,
        oee: noContext,
      })
    })
  })
})
