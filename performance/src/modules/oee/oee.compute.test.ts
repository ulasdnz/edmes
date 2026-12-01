import { describe, expect, it } from 'vitest'
import type {
  ProductStandardTimeline,
  QuantityAdjustmentRecord,
  ScrapEntryRecord,
  UnitJobWindow,
} from '../../lib/internal-api/production.client.js'
import type { SpeedSummaryWindow } from '../../lib/internal-api/telemetry.client.js'
import type { IPerformanceRuntimePolicy } from '../policy/policy.model.js'
import {
  computeOee,
  computePass,
  type OeeContext,
  type PassRequest,
  telemetryWindows,
  windowKey,
} from './oee.compute.js'
import type { StopInterval } from './oee.types.js'

// ── Fixtures ──────────────────────────────────────────────────────────────────

const MIN = 60_000
const WC = 'aaaaaaaaaaaaaaaaaaaaaaaa'
const MICRO = 'ffffffffffffffffffffffff'
const NON_OEE_SCRAP = 'eeeeeeeeeeeeeeeeeeeeeeee'
const at = (hhmm: string) => new Date(`2026-11-23T${hhmm}:00.000Z`)

const POLICY: IPerformanceRuntimePolicy = {
  _id: 'policy-id' as never,
  workCenterId: null,
  runModeDebounceMs: 0,
  microStopThresholdMs: 120_000,
  actualOutputWindowMode: 'execution_span',
  productivityAggregationMode: 'total_ratio',
  allowProductivityOver100: true,
  updatedBy: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
}

const standard = (
  idealOutputPerMinute: number,
  validFrom = '2026-11-01T00:00:00.000Z',
): ProductStandardTimeline => ({
  _id: `std-${idealOutputPerMinute}-${validFrom}`,
  validFrom,
  idealOutputPerMinute,
  counterMultiplier: 1,
  idealSpeed: null,
})

const job = (id: string, start: Date, end: Date, uom: string | null = 'pcs'): UnitJobWindow => ({
  jobOrderId: id,
  productId: `product-${uom}`,
  workCenterId: WC,
  uom,
  start,
  end,
})

const planned = (id: string, start: Date, end: Date): StopInterval => ({
  _id: id,
  workCenterId: WC,
  reasonId: 'planned-reason',
  source: 'planned',
  start,
  end,
})

const unplanned = (id: string, start: Date, end: Date, reasonId: string | null = null) => ({
  _id: id,
  workCenterId: WC,
  reasonId,
  source: 'unplanned' as const,
  start,
  end,
  linkedPlannedStopId: null,
})

const scrap = (
  id: string,
  amount: number,
  startTime: Date,
  endTime: Date,
  reasonId: string | null = null,
): ScrapEntryRecord => ({ _id: id, amount, reasonId, startTime, endTime })

const adjustment = (id: string, amount: number, time: Date): QuantityAdjustmentRecord => ({
  _id: id,
  amount,
  time,
})

type Facts = Omit<OeeContext, 'telemetry'>

const facts = (over: Partial<Facts> = {}): Facts => ({
  workCenter: {
    _id: WC,
    type: 'physical',
    productivityMode: 'count_based',
    tagBindings: { productionCounterTagId: 'tag-counter' },
  },
  policy: POLICY,
  nonOeeReasonIds: new Set(),
  knownReasonIds: new Set(),
  microStopReasonId: MICRO,
  jobWindows: [],
  planned: [],
  unplanned: [],
  upcomingPlanned: [],
  standards: {},
  quantityAdjustmentsByJobOrderId: {},
  scrapEntriesByJobOrderId: {},
  runningJob: null,
  ...over,
})

// A counter that counts `perMinute` steps a minute from `since` on
const counter =
  (perMinute: number, since = at('00:00')) =>
  (t: Date) =>
    (Math.max(0, t.getTime() - since.getTime()) / MIN) * perMinute

// The context telemetry gives for every window the pass asks for, read from a counter function
const measured = (f: Facts, request: PassRequest, count: (t: Date) => number): OeeContext => {
  const map = new Map()
  for (const w of telemetryWindows(f, request)) {
    map.set(windowKey(w), {
      from: w.from.toISOString(),
      to: w.to.toISOString(),
      value: count(w.to) - count(w.from),
      qualityFlags: [],
    })
  }
  return { ...f, telemetry: { measured: map, error: null, latest: null } }
}

const request = (over: Partial<PassRequest> = {}): PassRequest => ({
  workCenterId: WC,
  from: at('06:00'),
  to: at('10:00'),
  end: at('14:00'),
  step: null,
  variant: 'full',
  ...over,
})

// A job started 2 h ago (08:00) in an 8 h shift begun 4 h ago (06:00); now is 10:00. A 600 s
// planned stop at 09:00, 76 counter steps a minute while the job runs, 140 scrapped, -20 adjusted.
const shiftFacts = (over: Partial<Facts> = {}): Facts =>
  facts({
    jobWindows: [job('jo-1', at('08:00'), at('10:00'))],
    runningJob: { jobOrderId: 'jo-1', startTime: at('08:00'), uom: 'pcs' },
    planned: [planned('ps-1', at('09:00'), at('09:10'))],
    standards: { 'jo-1': [standard(40)] },
    quantityAdjustmentsByJobOrderId: { 'jo-1': [adjustment('qa-1', -20, at('09:30'))] },
    scrapEntriesByJobOrderId: { 'jo-1': [scrap('sc-1', 140, at('08:30'), at('09:30'))] },
    ...over,
  })

const steady = counter(76, at('08:00'))

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)

// ── Production ────────────────────────────────────────────────────────────────

describe('computePass production figures', () => {
  it('a kept piece (day or shift step) counts an adjustment at its from, never at its to', () => {
    // A job across the two pieces 06:00–08:00 and 08:00–10:00, adjusted at 06:00, 08:00 and 10:00
    const f = facts({
      jobWindows: [job('jo-1', at('06:00'), at('10:00'))],
      standards: { 'jo-1': [standard(40)] },
      quantityAdjustmentsByJobOrderId: {
        'jo-1': [
          adjustment('qa-a', 1, at('06:00')),
          adjustment('qa-b', 10, at('08:00')),
          adjustment('qa-c', 100, at('10:00')),
        ],
      },
    })
    const adjustmentsOf = (r: PassRequest) =>
      computePass(measured(f, r, steady), r).summary.production.adjustments
    for (const step of ['day', 'shift'] as const) {
      const piece = (from: string, to: string) =>
        request({ from: at(from), to: at(to), end: at(to), step, variant: 'production' })
      expect(adjustmentsOf(piece('06:00', '08:00'))).toBe(1)
      expect(adjustmentsOf(piece('08:00', '10:00'))).toBe(10)
    }
    // A pass read whole still counts one at its end, as it always did
    const whole = request({ from: at('06:00'), to: at('10:00'), end: at('10:00'), step: 'hour' })
    expect(adjustmentsOf({ ...whole, variant: 'production' })).toBe(111)
  })

  it('plannedSeconds is the job time in the period minus the planned stops: 7,200 − 600 = 6,600', () => {
    const r = request()
    const { production } = computePass(measured(shiftFacts(), r, steady), r).summary

    expect(production.plannedSeconds).toBe(6600)
  })

  it('plan is the standard rate × planned time: 40/min × 110 min = 4,400', () => {
    const r = request()
    const { production } = computePass(measured(shiftFacts(), r, steady), r).summary

    expect(production.plan).toBeCloseTo(4400, 9)
  })

  it('good = produced + adjustments − scrap: 9,120 − 20 − 140 = 8,960', () => {
    const r = request()
    const { production } = computePass(measured(shiftFacts(), r, steady), r).summary

    expect(production).toMatchObject({ produced: 9120, adjustments: -20, scrap: 140 })
    expect(production.good).toBeCloseTo(8960, 9)
  })

  it('byUom.pcs.planMinutes is the planned time of the unit: 110', () => {
    const r = request()
    const { production } = computePass(measured(shiftFacts(), r, steady), r).summary

    expect(production.byUom.pcs?.planMinutes).toBeCloseTo(110, 9)
    expect(production.byUom.pcs?.plan).toBeCloseTo(4400, 9)
    expect(production.byUom.pcs?.good).toBeCloseTo(8960, 9)
    expect(production.byUom.pcs?.scrap).toBeCloseTo(140, 9)
  })

  it('a standard that changes from 40/min to 60/min halfway: plan is the sum of both segments', () => {
    const f = shiftFacts({
      standards: { 'jo-1': [standard(40), standard(60, at('09:00').toISOString())] },
    })
    const r = request()
    const { production } = computePass(measured(f, r, steady), r).summary

    // 08:00-09:00 at 40/min: 60 min; 09:00-10:00 at 60/min less the 10 min stop: 50 min
    expect(production.plan).toBeCloseTo(40 * 60 + 60 * 50, 9)
  })

  it('the same standard change keeps planMinutes the planned minutes: each segment ÷ its own rate', () => {
    const f = shiftFacts({
      standards: { 'jo-1': [standard(40), standard(60, at('09:00').toISOString())] },
    })
    const r = request()
    const { production } = computePass(measured(f, r, steady), r).summary

    expect(production.byUom.pcs?.planMinutes).toBeCloseTo(110, 9)
  })

  it('two job orders of different units: byUom has both, each with its own good, plan, scrap and planMinutes', () => {
    const f = facts({
      jobWindows: [
        job('jo-a', at('06:00'), at('08:00'), 'pcs'),
        job('jo-b', at('08:00'), at('10:00'), 'm'),
      ],
      standards: { 'jo-a': [standard(40)], 'jo-b': [standard(10)] },
      scrapEntriesByJobOrderId: {
        'jo-a': [scrap('sc-a', 30, at('06:00'), at('07:00'))],
        'jo-b': [scrap('sc-b', 5, at('09:00'), at('10:00'))],
      },
      quantityAdjustmentsByJobOrderId: { 'jo-b': [adjustment('qa-b', 2, at('09:00'))] },
    })
    const r = request()
    // 40 steps a minute while A runs, 9 while B runs
    const count = (t: Date) =>
      t <= at('08:00') ? counter(40, at('06:00'))(t) : 4800 + counter(9, at('08:00'))(t)
    const { production } = computePass(measured(f, r, count), r).summary

    expect(Object.keys(production.byUom).sort()).toEqual(['m', 'pcs'])
    expect(production.byUom.pcs?.good).toBeCloseTo(4800 - 30, 9)
    expect(production.byUom.pcs?.plan).toBeCloseTo(40 * 120, 9)
    expect(production.byUom.pcs?.scrap).toBeCloseTo(30, 9)
    expect(production.byUom.pcs?.planMinutes).toBeCloseTo(120, 9)
    expect(production.byUom.m?.good).toBeCloseTo(9 * 120 + 2 - 5, 9)
    expect(production.byUom.m?.plan).toBeCloseTo(10 * 120, 9)
    expect(production.byUom.m?.scrap).toBeCloseTo(5, 9)
    expect(production.byUom.m?.planMinutes).toBeCloseTo(120, 9)
  })

  it("a job order whose unit production cannot find stays in every total, under the key ''", () => {
    const f = shiftFacts({ jobWindows: [job('jo-1', at('08:00'), at('10:00'), null)] })
    const r = request()
    const { production } = computePass(measured(f, r, steady), r).summary

    expect(Object.keys(production.byUom)).toEqual([''])
    expect(production.byUom['']?.good).toBeCloseTo(8960, 9)
    expect(production.good).toBeCloseTo(8960, 9)
  })

  it('a job started before the shift: jobProduced counts from its start, so it is above produced', () => {
    const f = shiftFacts({
      jobWindows: [job('jo-1', at('05:00'), at('10:00'))],
      runningJob: { jobOrderId: 'jo-1', startTime: at('05:00'), uom: 'pcs' },
    })
    const r = request()
    const { production } = computePass(measured(f, r, counter(76, at('05:00'))), r).summary

    expect(production.produced).toBe(76 * 240)
    expect(production.jobProduced).toBe(76 * 300)
    expect(production.jobProduced as number).toBeGreaterThan(production.produced)
  })

  it('jobProduced is null without a running job', () => {
    const f = shiftFacts({ runningJob: null })
    const r = request()
    const { production } = computePass(measured(f, r, steady), r).summary

    expect(production.jobProduced).toBeNull()
    expect(production.planToEnd).toBeNull()
  })

  it('planToEnd with 3 h left and a recorded 30 min planned stop in it, at 40/min → 6,000', () => {
    const f = shiftFacts({
      jobWindows: [job('jo-1', at('08:00'), at('11:00'))],
      upcomingPlanned: [{ start: at('12:00'), end: at('12:30') }],
    })
    const r = request({ to: at('11:00') })
    const { production } = computePass(measured(f, r, steady), r).summary

    expect(production.planToEnd).toBeCloseTo(6000, 9)
  })

  it('a speed-measured work center gives the latest speed sample; a count-based one null', () => {
    const r = request()
    const speedFacts = shiftFacts({
      workCenter: {
        _id: WC,
        type: 'physical',
        productivityMode: 'speed_based',
        tagBindings: { speedTagId: 'tag-speed' },
      },
      standards: { 'jo-1': [{ ...standard(40), idealSpeed: 400 }] },
    })
    const map = new Map<string, SpeedSummaryWindow>()
    for (const w of telemetryWindows(speedFacts, r)) {
      const durationMs = w.to.getTime() - w.from.getTime()
      map.set(windowKey(w), {
        from: w.from.toISOString(),
        to: w.to.toISOString(),
        durationMs,
        timeWeightedAverage: 380,
        valueArea: 380 * durationMs,
        sampleCount: 1,
      })
    }
    const latest = { value: 380, occurredAt: '2026-11-23T09:59:58.000Z', unit: 'm/min' }
    const speedCtx: OeeContext = {
      ...speedFacts,
      telemetry: { measured: map, error: null, latest },
    }

    expect(computePass(speedCtx, r).summary.production.speed).toEqual(latest)
    expect(computePass(measured(shiftFacts(), r, steady), r).summary.production.speed).toBeNull()
  })

  it('counts outside a job window (a setup before the job started) are not in produced', () => {
    const r = request()
    // 500 setup counts between 07:00 and 08:00, then 76 a minute while the job runs
    const count = (t: Date) =>
      t <= at('07:00') ? 0 : t <= at('08:00') ? counter(500 / 60, at('07:00'))(t) : 500 + steady(t)
    const { production } = computePass(measured(shiftFacts(), r, count), r).summary

    expect(production.produced).toBeCloseTo(9120, 9)
  })
})

// ── OEE headline and composition ──────────────────────────────────────────────

describe('computePass OEE summary', () => {
  it('summary.oee carries status, oee, availability, productivity and quality as unrounded ratios', () => {
    // A 7 min unplanned stop and the 10 min planned stop, whose reason affects OEE here, in the
    // 120 min job: availability 103 ÷ 120
    const f = shiftFacts({ unplanned: [unplanned('us-1', at('08:20'), at('08:27'))] })
    const r = request()
    const ctx = measured(f, r, steady)
    const { oee } = computePass(ctx, r).summary
    const output = computeOee(ctx, { from: r.from, to: r.to })

    expect(Object.keys(oee ?? {}).sort()).toEqual(
      ['availability', 'oee', 'productivity', 'quality', 'status'].sort(),
    )
    expect(oee?.status).toBe('ok')
    expect(oee?.availability).toBe(output.availability.ratio)
    expect(oee?.availability).toBeCloseTo(103 / 120, 12)
    expect(oee?.productivity).toBe(output.productivity.ratio)
    expect(oee?.quality).toBe(output.quality.ratio)
    expect(oee?.oee).toBe(
      output.availability.ratio * output.productivity.ratio * output.quality.ratio,
    )
  })

  it("composition: plannedMs and runMs are the availability figures, jobs the breakdown's ratios, capped per policy", () => {
    const f = shiftFacts({
      jobWindows: [job('jo-a', at('06:00'), at('08:00')), job('jo-1', at('08:00'), at('10:00'))],
      standards: { 'jo-a': [standard(50)], 'jo-1': [standard(40)] },
      unplanned: [unplanned('us-1', at('07:00'), at('07:15'))],
    })
    const r = request()
    const ctx = measured(f, r, counter(45))
    const { composition } = computePass(ctx, r).summary
    const output = computeOee(ctx, { from: r.from, to: r.to })

    // POLICY allows over 100%: the breakdown's ratios as they are
    expect(composition?.plannedMs).toBe(output.availability.oeeEligibleTimeMs)
    expect(composition?.runMs).toBe(output.availability.effectiveRunTimeMs)
    expect(composition?.jobs).toEqual(
      output.productivity.jobOrders.map(j => ({ runMs: j.productionRunMs, ratio: j.ratio })),
    )
    expect(composition?.jobs).toHaveLength(2)
    expect(composition?.quality).toEqual({
      status: output.quality.status,
      ratio: output.quality.ratio,
    })
  })

  it('[Ruling 59] composition: a job whose productivity cannot be calculated (no standard) is left out of jobs and counted in notCalculableJobs; plannedMs, runMs and quality are unchanged', () => {
    const f = shiftFacts({
      jobWindows: [job('jo-a', at('06:00'), at('08:00')), job('jo-1', at('08:00'), at('10:00'))],
      standards: { 'jo-a': [], 'jo-1': [standard(40)] },
    })
    const r = request()
    const ctx = measured(f, r, counter(45))
    const { composition } = computePass(ctx, r).summary
    const output = computeOee(ctx, { from: r.from, to: r.to })

    expect(output.productivity.jobOrders.map(j => [j.jobOrderId, j.notCalculable])).toEqual([
      ['jo-a', true],
      ['jo-1', false],
    ])
    const calculable = output.productivity.jobOrders[1]
    expect(composition?.jobs).toEqual([
      { runMs: calculable?.productionRunMs, ratio: calculable?.ratio },
    ])
    expect(composition?.notCalculableJobs).toBe(1)
    expect(composition?.plannedMs).toBe(output.availability.oeeEligibleTimeMs)
    expect(composition?.runMs).toBe(output.availability.effectiveRunTimeMs)
    expect(composition?.quality).toEqual({
      status: output.quality.status,
      ratio: output.quality.ratio,
    })
  })

  it('[Ruling 59] composition: every job calculable → notCalculableJobs 0', () => {
    const r = request()
    const { composition } = computePass(measured(shiftFacts(), r, steady), r).summary

    expect(composition?.notCalculableJobs).toBe(0)
  })

  // 44 counts a minute against a 40/min standard, with no adjustment: the job runs at 1.10
  const fastJob = (allowProductivityOver100: boolean) => {
    const f = shiftFacts({
      policy: { ...POLICY, allowProductivityOver100 },
      quantityAdjustmentsByJobOrderId: {},
    })
    const r = request()
    const ctx = measured(f, r, counter(44, at('08:00')))
    return { composition: computePass(ctx, r).summary.composition, output: computeOee(ctx, r) }
  }

  it('composition: a job at 1.10 counts as 1.00 when the policy forbids over 100%', () => {
    const { composition, output } = fastJob(false)

    expect(output.productivity.jobOrders[0]?.ratio).toBeCloseTo(1.1, 12)
    expect(composition?.jobs).toEqual([
      { runMs: output.productivity.jobOrders[0]?.productionRunMs, ratio: 1 },
    ])
  })

  it('composition: a job at 1.10 stays 1.10 when the policy allows over 100%', () => {
    const { composition, output } = fastJob(true)

    expect(composition?.jobs).toHaveLength(1)
    expect(composition?.jobs[0]?.ratio).toBeCloseTo(1.1, 12)
    expect(composition?.jobs[0]?.runMs).toBe(output.productivity.jobOrders[0]?.productionRunMs)
  })

  it('detail is the public OEE answer of the period', () => {
    const r = request()
    const { detail } = computePass(measured(shiftFacts(), r, steady), r)

    expect(detail).toMatchObject({
      workCenterId: WC,
      range: { from: r.from.toISOString(), to: r.to.toISOString() },
      availability: { status: 'ok' },
      productivity: { status: 'ok' },
      quality: { status: 'ok' },
      oee: { status: 'ok' },
    })
  })
})

// ── Variants, scrap reasons and downtime ──────────────────────────────────────

describe('computePass constraints', () => {
  it('variant production gives the same production figures as full, and no OEE, composition, timeline or detail', () => {
    // The brief's three unplanned stops: full reads them for its OEE; production ignores them
    const f = shiftFacts({
      unplanned: [
        unplanned('us-1', at('08:10'), at('08:20')),
        unplanned('us-2', at('08:40'), at('08:55'), 'some-reason'),
        unplanned('us-3', at('09:20'), at('09:50')),
      ],
    })
    const full = request()
    const production = request({ variant: 'production' })
    const fullResult = computePass(measured(f, full, steady), full)
    const productionResult = computePass(measured(f, production, steady), production)

    expect(fullResult.summary.oee?.availability).toBeLessThan(1)
    expect(productionResult.summary.production).toEqual(fullResult.summary.production)
    expect(productionResult.summary.production).toMatchObject({
      produced: 9120,
      plannedSeconds: 6600,
    })
    expect(productionResult.summary.production.good).toBeCloseTo(8960, 9)
    expect(productionResult.summary.oee).toBeNull()
    expect(productionResult.summary.composition).toBeNull()
    expect(productionResult.timeline).toBeNull()
    expect(productionResult.detail).toBeNull()
  })

  it('three unplanned stops added: the same plan (downtime stays in the plan)', () => {
    const r = request()
    const without = computePass(measured(shiftFacts(), r, steady), r).summary.production
    const withStops = shiftFacts({
      unplanned: [
        unplanned('us-1', at('08:10'), at('08:20')),
        unplanned('us-2', at('08:40'), at('08:55'), 'some-reason'),
        unplanned('us-3', at('09:20'), at('09:50')),
      ],
    })
    const withDowntime = computePass(measured(withStops, r, steady), r).summary

    expect(withDowntime.production.plan).toBe(without.plan)
    expect(withDowntime.production.plannedSeconds).toBe(without.plannedSeconds)
    expect(withDowntime.oee?.availability).toBeLessThan(1)
  })

  it('60 more scrap with a reason that does not affect OEE: good 8,900, while the OEE quality ratio is unchanged', () => {
    const r = request()
    const before = computePass(measured(shiftFacts(), r, steady), r).summary
    const withNonOee = shiftFacts({
      nonOeeReasonIds: new Set([NON_OEE_SCRAP]),
      knownReasonIds: new Set([NON_OEE_SCRAP]),
      scrapEntriesByJobOrderId: {
        'jo-1': [
          scrap('sc-1', 140, at('08:30'), at('09:30')),
          scrap('sc-2', 60, at('09:00'), at('09:30'), NON_OEE_SCRAP),
        ],
      },
    })
    const after = computePass(measured(withNonOee, r, steady), r).summary

    expect(after.production.good).toBeCloseTo(8900, 9)
    expect(after.production.scrap).toBeCloseTo(200, 9)
    expect(after.oee?.quality).toBe(before.oee?.quality)
  })

  it('a counter-only error on the tag fails the pass that needs its windows with error.tag_kind_mismatch, its cause telemetry code', () => {
    const r = request()
    const failing: OeeContext = {
      ...shiftFacts(),
      telemetry: { measured: null, error: 'historian.counter_only', latest: null },
    }
    const idle: OeeContext = { ...failing, jobWindows: [], runningJob: null }

    expect(() => computePass(failing, r)).toThrow(
      expect.objectContaining({
        statusCode: 409,
        message: 'error.tag_kind_mismatch',
        cause: 'historian.counter_only',
      }),
    )
    expect(computePass(idle, r).summary.production.produced).toBe(0)
  })

  it('a work center without a bound tag counts no output, as before', () => {
    const r = request()
    const unbound: OeeContext = {
      ...shiftFacts({
        workCenter: { _id: WC, type: 'physical', productivityMode: 'count_based' },
      }),
      telemetry: { measured: null, error: null, latest: null },
    }

    const { production, oee } = computePass(unbound, r).summary
    expect(production.produced).toBe(0)
    expect(production.plan).toBeCloseTo(4400, 9)
    // Only the -20 adjustment against the 120 min × 40/min target
    expect(oee?.productivity).toBeCloseTo(-20 / 4800, 12)
  })

  it('the same context and request computed twice: equal results, and the context is not modified', () => {
    const r = request({ step: 'hour' })
    const ctx = measured(shiftFacts(), r, steady)
    const copy = structuredClone(ctx)

    const first = computePass(ctx, r)
    const second = computePass(ctx, r)

    expect(second).toEqual(first)
    expect(ctx).toEqual(copy)
  })
})

// ── Buckets ───────────────────────────────────────────────────────────────────

describe('computePass buckets', () => {
  // A job over the whole period with stops across hour edges, scrap over two hours and an
  // adjustment in the third hour
  const bucketFacts = () =>
    facts({
      jobWindows: [job('jo-1', at('06:00'), at('10:00'))],
      runningJob: { jobOrderId: 'jo-1', startTime: at('06:00'), uom: 'pcs' },
      planned: [planned('ps-1', at('06:50'), at('07:10'))],
      unplanned: [unplanned('us-1', at('07:55'), at('08:20'))],
      standards: { 'jo-1': [standard(40), standard(50, at('08:30').toISOString())] },
      quantityAdjustmentsByJobOrderId: { 'jo-1': [adjustment('qa-1', 12, at('08:15'))] },
      scrapEntriesByJobOrderId: { 'jo-1': [scrap('sc-1', 90, at('06:30'), at('08:00'))] },
    })

  it("each bucket's OEE equals computePass over that hour alone", () => {
    const f = bucketFacts()
    const r = request({ step: 'hour' })
    const { buckets } = computePass(measured(f, r, counter(42)), r)

    expect(buckets).toHaveLength(4)
    for (const b of buckets ?? []) {
      const hour = request({ from: new Date(b.from), to: new Date(b.to), end: new Date(b.to) })
      const alone = computePass(measured(f, hour, counter(42)), hour).summary
      expect(b.oee).toEqual(alone.oee)
      expect(b.composition).toEqual(alone.composition)
    }
  })

  it("the buckets' good and plan sum to the pass totals", () => {
    const f = bucketFacts()
    const r = request({ step: 'hour' })
    const { buckets, summary } = computePass(measured(f, r, counter(42)), r)
    const pcs = (buckets ?? []).map(b => b.production.byUom.pcs)

    expect(sum(pcs.map(p => p?.good ?? 0))).toBeCloseTo(summary.production.good, 9)
    expect(sum(pcs.map(p => p?.plan ?? 0))).toBeCloseTo(summary.production.plan, 9)
    expect(sum(pcs.map(p => p?.scrap ?? 0))).toBeCloseTo(summary.production.scrap, 9)
    expect(sum(pcs.map(p => p?.planMinutes ?? 0))).toBeCloseTo(
      summary.production.byUom.pcs?.planMinutes ?? 0,
      9,
    )
  })

  it('an adjustment falls in the bucket of its time', () => {
    const f = bucketFacts()
    const r = request({ step: 'hour', variant: 'production' })
    const { buckets } = computePass(measured({ ...f, unplanned: [] }, r, counter(42)), r)
    const ofHour = (hhmm: string) =>
      (buckets ?? []).find(b => b.from === at(hhmm).toISOString())?.production.byUom.pcs

    // 42 a minute, so good minus that hour's produced and scrap is its adjustment
    expect(ofHour('08:00')?.good).toBeCloseTo(42 * 60 + 12, 9)
    expect(ofHour('09:00')?.good).toBeCloseTo(42 * 60, 9)
  })

  it('a scrap entry for 12:00–14:00 lowers the 12–13 and 13–14 buckets by half each', () => {
    const f = facts({
      jobWindows: [job('jo-1', at('12:00'), at('14:00'))],
      standards: { 'jo-1': [standard(40)] },
      scrapEntriesByJobOrderId: { 'jo-1': [scrap('sc-1', 100, at('12:00'), at('14:00'))] },
    })
    const r = request({ from: at('12:00'), to: at('14:00'), end: at('14:00'), step: 'hour' })
    const { buckets } = computePass(measured(f, r, counter(40)), r)

    expect(buckets?.map(b => b.production.byUom.pcs?.scrap)).toEqual([50, 50])
    expect(buckets?.map(b => b.production.byUom.pcs?.good)).toEqual([2400 - 50, 2400 - 50])
  })

  it('a stop that spans an hour edge is classified on its whole length before it is cut', () => {
    const threshold = POLICY.microStopThresholdMs
    // A run-mode stop as the unplanned-stop service records it: a micro stop when its whole length
    // is at most the policy's threshold
    const runModeStop = (id: string, start: Date, lengthMs: number) =>
      unplanned(
        id,
        start,
        new Date(start.getTime() + lengthMs),
        lengthMs <= threshold ? MICRO : null,
      )
    // Above the threshold as a whole, below it in each of its pieces on either side of 13:00
    const longBefore = threshold / 2 + 15_000
    const longAfter = threshold / 2 + 45_000
    const long = runModeStop(
      'us-long',
      new Date(at('13:00').getTime() - longBefore),
      longBefore + longAfter,
    )
    // Below the threshold as a whole, across 14:00
    const short = runModeStop(
      'us-short',
      new Date(at('14:00').getTime() - 30_000),
      threshold - 30_000,
    )
    expect(longBefore + longAfter).toBeGreaterThan(threshold)
    expect(Math.max(longBefore, longAfter)).toBeLessThan(threshold)

    const f = facts({
      jobWindows: [job('jo-1', at('12:00'), at('15:00'))],
      standards: { 'jo-1': [standard(40)] },
      unplanned: [long, short],
    })
    const r = request({ from: at('12:00'), to: at('15:00'), end: at('15:00'), step: 'hour' })
    const { buckets } = computePass(measured(f, r, counter(40)), r)
    const availability = buckets?.map(b => b.oee?.availability) ?? []

    // The long stop is downtime in both hours, piece by piece; the micro stop in neither
    const hourMs = 3_600_000
    expect(availability[0]).toBeCloseTo((hourMs - longBefore) / hourMs, 12)
    expect(availability[1]).toBeCloseTo((hourMs - longAfter) / hourMs, 12)
    expect(availability[2]).toBe(1)
  })

  it("step 'shift' with two occurrences gives two buckets, each labelled", () => {
    const f = facts({
      jobWindows: [job('jo-1', at('06:00'), at('18:00'))],
      standards: { 'jo-1': [standard(40)] },
    })
    const r = request({
      to: at('18:00'),
      end: at('22:00'),
      step: 'shift',
      shiftOccurrences: [
        { shiftId: 's-1', name: 'Morning', startedAt: at('06:00'), endsAt: at('14:00') },
        { shiftId: 's-2', name: 'Evening', startedAt: at('14:00'), endsAt: at('22:00') },
      ],
    })
    const { buckets } = computePass(measured(f, r, counter(40)), r)

    expect(buckets?.map(b => ({ from: b.from, to: b.to, label: b.label }))).toEqual([
      {
        from: at('06:00').toISOString(),
        to: at('14:00').toISOString(),
        label: 'Morning 2026-11-23',
      },
      {
        from: at('14:00').toISOString(),
        to: at('18:00').toISOString(),
        label: 'Evening 2026-11-23',
      },
    ])
    expect(buckets?.map(b => b.production.byUom.pcs?.plan)).toEqual([40 * 480, 40 * 240])
  })

  it("[Ruling 57] step 'shift' with job time before the first occurrence, between two and after the last → a step for each of those parts, outsideShifts true and labelled with its start's plant date; the steps add up to the pass", () => {
    // Plant time is UTC+3: 04:00Z is 07:00 on the 23rd
    const f = facts({
      jobWindows: [job('jo-1', at('04:00'), at('20:00'))],
      standards: { 'jo-1': [standard(40)] },
      scrapEntriesByJobOrderId: { 'jo-1': [scrap('sc-1', 100, at('11:00'), at('15:00'))] },
    })
    const r = request({
      from: at('04:00'),
      to: at('20:00'),
      end: at('22:00'),
      step: 'shift',
      variant: 'production',
      shiftOccurrences: [
        { shiftId: 's-1', name: 'Morning', startedAt: at('06:00'), endsAt: at('12:00') },
        { shiftId: 's-2', name: 'Evening', startedAt: at('14:00'), endsAt: at('18:00') },
      ],
    })
    const { buckets, summary } = computePass(measured(f, r, counter(42)), r)

    expect(buckets?.map(b => [b.from, b.to, b.label, b.outsideShifts])).toEqual([
      [at('04:00').toISOString(), at('06:00').toISOString(), '2026-11-23', true],
      [at('06:00').toISOString(), at('12:00').toISOString(), 'Morning 2026-11-23', false],
      [at('12:00').toISOString(), at('14:00').toISOString(), '2026-11-23', true],
      [at('14:00').toISOString(), at('18:00').toISOString(), 'Evening 2026-11-23', false],
      [at('18:00').toISOString(), at('20:00').toISOString(), '2026-11-23', true],
    ])
    const pcs = (buckets ?? []).map(b => b.production.byUom.pcs)
    // The production outside the shifts is in the steps: 42 a minute for 2 hours each
    expect(pcs.map(p => p?.plan)).toEqual([40 * 120, 40 * 360, 40 * 120, 40 * 240, 40 * 120])
    expect(pcs[0]?.good).toBeCloseTo(42 * 120, 9)
    expect(pcs[4]?.good).toBeCloseTo(42 * 120, 9)
    expect(sum(pcs.map(p => p?.good ?? 0))).toBeCloseTo(summary.production.good, 9)
    expect(sum(pcs.map(p => p?.plan ?? 0))).toBeCloseTo(summary.production.plan, 9)
    expect(sum(pcs.map(p => p?.scrap ?? 0))).toBeCloseTo(summary.production.scrap, 9)
  })

  it("[Ruling 57] steps 'hour' and 'day' carry no outsideShifts", () => {
    const r = request({ step: 'hour' })
    const { buckets } = computePass(measured(shiftFacts(), r, steady), r)

    expect(buckets?.length).toBeGreaterThan(0)
    expect(buckets?.every(b => !('outsideShifts' in b))).toBe(true)
  })

  it('a pass without a step has no buckets', () => {
    const r = request()
    expect(computePass(measured(shiftFacts(), r, steady), r).buckets).toBeNull()
  })

  it('a bucket with no job time has no OEE context and no production', () => {
    // The job starts at 08:00: 06-07 and 07-08 have no planned time
    const r = request({ step: 'hour' })
    const { buckets } = computePass(measured(shiftFacts(), r, steady), r)

    expect(buckets?.slice(0, 2).map(b => b.oee?.status)).toEqual(['no_context', 'no_context'])
    expect(buckets?.slice(0, 2).map(b => b.production.byUom)).toEqual([{}, {}])
    expect(buckets?.slice(2).map(b => b.oee?.status)).toEqual(['ok', 'ok'])
  })
})

// ── Timeline ──────────────────────────────────────────────────────────────────

describe('computePass timeline', () => {
  const timelineFacts = () =>
    shiftFacts({
      unplanned: [
        unplanned('us-1', at('08:30'), at('08:40')),
        unplanned('us-2', at('09:05'), at('09:20'), 'jam-reason'),
      ],
    })

  it('segments are contiguous, in time order, and their durations sum to the period', () => {
    const r = request()
    const { timeline } = computePass(measured(timelineFacts(), r, steady), r)
    const segments = timeline ?? []

    expect(segments[0]?.from).toBe(r.from.toISOString())
    expect(segments.at(-1)?.to).toBe(r.to.toISOString())
    for (let i = 1; i < segments.length; i++) {
      expect(segments[i]?.from).toBe(segments[i - 1]?.to)
    }
    const total = sum(segments.map(s => Date.parse(s.to) - Date.parse(s.from)))
    expect(total).toBe(r.to.getTime() - r.from.getTime())
    for (const s of segments) {
      expect(['running', 'unplanned_stop', 'planned_stop', 'idle']).toContain(s.kind)
    }
  })

  it('shows idle before the job, running, the stops with their reasons, an unplanned stop inside a planned one as planned', () => {
    const r = request()
    const { timeline } = computePass(measured(timelineFacts(), r, steady), r)

    expect(timeline).toEqual([
      {
        kind: 'idle',
        from: '2026-11-23T06:00:00.000Z',
        to: '2026-11-23T08:00:00.000Z',
        reasonId: null,
        jobOrderId: null,
      },
      {
        kind: 'running',
        from: '2026-11-23T08:00:00.000Z',
        to: '2026-11-23T08:30:00.000Z',
        reasonId: null,
        jobOrderId: 'jo-1',
      },
      {
        kind: 'unplanned_stop',
        from: '2026-11-23T08:30:00.000Z',
        to: '2026-11-23T08:40:00.000Z',
        reasonId: null,
        jobOrderId: 'jo-1',
      },
      {
        kind: 'running',
        from: '2026-11-23T08:40:00.000Z',
        to: '2026-11-23T09:00:00.000Z',
        reasonId: null,
        jobOrderId: 'jo-1',
      },
      {
        kind: 'planned_stop',
        from: '2026-11-23T09:00:00.000Z',
        to: '2026-11-23T09:10:00.000Z',
        reasonId: 'planned-reason',
        jobOrderId: 'jo-1',
      },
      {
        kind: 'unplanned_stop',
        from: '2026-11-23T09:10:00.000Z',
        to: '2026-11-23T09:20:00.000Z',
        reasonId: 'jam-reason',
        jobOrderId: 'jo-1',
      },
      {
        kind: 'running',
        from: '2026-11-23T09:20:00.000Z',
        to: '2026-11-23T10:00:00.000Z',
        reasonId: null,
        jobOrderId: 'jo-1',
      },
    ])
  })
})
