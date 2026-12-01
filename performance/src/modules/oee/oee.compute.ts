import { CustomError } from '@mes/core'
import type {
  ProductStandardTimeline,
  QuantityAdjustmentRecord,
  ScrapEntryRecord,
  UnitJobWindow,
} from '../../lib/internal-api/production.client.js'
import type { ShiftOccurrence } from '../../lib/internal-api/shift.client.js'
import type {
  ProducedSummary,
  ProducedSummaryWindow,
  SpeedSummary,
  SpeedSummaryWindow,
  SummaryWindow,
} from '../../lib/internal-api/telemetry.client.js'
import type { WorkCenterSnapshot } from '../../lib/internal-api/work-center.client.js'
import { clip, type Interval, mergeIntervals, subtractOne } from '../../utils/intervals.js'
import { bucketsOf, fixedBuckets, shiftBuckets } from '../monitoring/range.js'
import type { StateValue } from '../monitoring/state.js'
import type { IPerformanceRuntimePolicy } from '../policy/policy.model.js'
import { type AvailabilityResult, calculateAvailability } from './availability.calc.js'
import type { Diagnostic } from './diagnostics.js'
import { type NormalizeOutput, normalize } from './interval-normalizer.js'
import type { JobWindow, OeeRange, StopInterval } from './oee.types.js'
import {
  actualOutputWindowsForJo,
  calculateProductivity,
  countedOutput,
  type ProductivityResult,
  speedOutput,
  splitAtBoundaries,
  splitAtStandards,
} from './productivity.calc.js'
import { calculateQuality, type QualityResult, type QualityStatus } from './quality.calc.js'

// ── Requests and contexts ─────────────────────────────────────────────────────

// Fixed steps of `seconds` lie on a grid from `origin`, the period's own start when not given
export type PassStep = 'hour' | 'day' | 'shift' | { seconds: number; origin?: Date } | null

// One work center, one period and its buckets
export interface PassRequest {
  workCenterId: string
  from: Date
  // The end of what has been measured
  to: Date
  // The end of the period `to` belongs to, such as the end of the current shift
  end: Date
  step: PassStep
  shiftOccurrences?: ShiftOccurrence[]
  // `production` computes production and plan only: no unplanned stops, no OEE factor
  variant: 'full' | 'production'
  // Until when the pass is kept once its period has closed (closed-period figures spec, section 3):
  // the moment the range that reads it can no longer ask for it. Not part of the key.
  keepUntil?: Date
}

export interface TelemetryFacts {
  // Every window asked of the tag, by windowKey. Null when the work center has no tag to read or
  // telemetry does not know it: its output counts as 0, as a missing summary always did.
  measured: Map<string, ProducedSummaryWindow | SpeedSummaryWindow> | null
  // The tag cannot give what was asked, such as produced counts of a tag that is not a counter
  error: string | null
  latest: { value: number; occurredAt: string; unit: string | null } | null
  // The summaries call that should have answered the tag failed: every read of the tag throws it
  failure?: unknown
}

// Everything one pass reads, loaded beforehand by loadContexts
export interface OeeContext {
  workCenter: WorkCenterSnapshot | null
  policy: IPerformanceRuntimePolicy
  nonOeeReasonIds: Set<string>
  knownReasonIds: Set<string>
  microStopReasonId: string
  // The job windows that overlap the request's period; a running one ends at `to` or later
  jobWindows: UnitJobWindow[]
  planned: StopInterval[]
  unplanned: StopInterval[]
  // The planned stops on record between `to` and `end`
  upcomingPlanned: Interval[]
  standards: Record<string, ProductStandardTimeline[]>
  quantityAdjustmentsByJobOrderId: Record<string, QuantityAdjustmentRecord[]>
  scrapEntriesByJobOrderId: Record<string, ScrapEntryRecord[]>
  // The job order running on the work center, when it started before `to`
  runningJob: { jobOrderId: string; startTime: Date; uom: string | null } | null
  telemetry: TelemetryFacts
}

// What the telemetry windows of a pass depend on
export type WindowFacts = Omit<OeeContext, 'telemetry' | 'knownReasonIds'>

// ── Results ───────────────────────────────────────────────────────────────────

type FactorStatus = 'ok' | 'no_context' | 'not_calculable'

export interface AvailabilityFigures {
  plannedMs: number
  runMs: number
  downtimeMs: number
  excludedStopMs: number
}

export interface ProductivityFigures {
  actualOutput: number
  idealOutput: number
  jobs: Array<{
    jobOrderId: string
    runMs: number
    ratio: number
    actualOutput: number
    idealOutput: number
  }>
}

export interface QualityFigures {
  total: number
  good: number
  oeeScrap: number
  excludedScrap: number
}

// Beside the rounded percentage, the unrounded ratio and the figures it comes from. A virtual work
// center composed by average or by weight has no figures.
type OeeFactorResponse<Figures> = {
  percentage: number
  status: FactorStatus
  diagnostics: Diagnostic[]
  ratio: number
  figures: Figures | null
}

type OeeStatus = 'ok' | 'no_context' | 'not_calculable'

export type OeePublicResponse = {
  workCenterId: string
  // Null when the named shift does not exist
  range: { from: string; to: string } | null
  availability: OeeFactorResponse<AvailabilityFigures>
  productivity: OeeFactorResponse<ProductivityFigures>
  quality: OeeFactorResponse<QualityFigures>
  oee: { percentage: number; status: OeeStatus; diagnostics: Diagnostic[]; ratio: number }
  diagnostics: Diagnostic[]
}

export type OeeOutput = {
  availability: AvailabilityResult
  productivity: ProductivityResult
  quality: QualityResult
}

// Unrounded ratios
export interface OeeHeadline {
  status: OeeStatus
  oee: number
  availability: number
  productivity: number
  quality: number
}

// The figures the plant composition sums across work centers (spec §3.3)
export interface OeeComposition {
  plannedMs: number
  runMs: number
  // The jobs whose productivity can be calculated
  jobs: Array<{ runMs: number; ratio: number }>
  // How many jobs were left out of `jobs` because their productivity cannot be calculated, such as
  // one whose product has no standard (Ruling 59)
  notCalculableJobs: number
  quality: { status: QualityStatus; ratio: number }
}

export interface UnitFigures {
  good: number
  plan: number
  scrap: number
  // The unit's plan in time: each job segment's plan ÷ its idealOutputPerMinute, summed
  planMinutes: number
}

export interface ProductionFigures {
  // Counted inside job windows only
  produced: number
  // produced + adjustments − scrap, with all scrap whatever its reason
  good: number
  scrap: number
  adjustments: number
  // The standard rate × planned time; it never reads unplanned stops
  plan: number
  // Job time minus planned stops
  plannedSeconds: number
  // Produced since the running job order started
  jobProduced: number | null
  // The running job's standard rate × planned time from `to` to `end`, less the planned stops on
  // record in that time
  planToEnd: number | null
  // The running job's unit, the byUom key planToEnd belongs to; null with planToEnd
  planToEndUom: string | null
  // By unit symbol; '' for a job order whose unit cannot be found
  byUom: Record<string, UnitFigures>
  speed: { value: number; occurredAt: string; unit: string | null } | null
}

export interface PassSummary {
  oee: OeeHeadline | null
  composition: OeeComposition | null
  production: ProductionFigures
  from: string
  to: string
}

export interface PassBucket {
  from: string
  to: string
  label: string | null
  // A shift step's buckets only: true for a part of the period none of the work center's shift
  // occurrences covers (Ruling 57)
  outsideShifts?: boolean
  oee: OeeHeadline | null
  composition: OeeComposition | null
  production: Pick<ProductionFigures, 'byUom'>
  // The public OEE answer of the bucket alone
  detail: OeePublicResponse | null
}

export interface TimelineSegment {
  kind: StateValue
  from: string
  to: string
  reasonId: string | null
  jobOrderId: string | null
}

export interface PassResult {
  summary: PassSummary
  timeline: TimelineSegment[] | null
  buckets: PassBucket[] | null
  detail: OeePublicResponse | null
}

// ── Public OEE answer ─────────────────────────────────────────────────────────

export function toPercentage(ratio: number): number {
  return Math.round(Math.max(0, ratio) * 100)
}

export function resolveOeeStatus(a: FactorStatus, p: FactorStatus, q: FactorStatus): OeeStatus {
  if (a === 'not_calculable' || p === 'not_calculable' || q === 'not_calculable') {
    return 'not_calculable'
  }
  if (a === 'no_context' && p === 'no_context' && q === 'no_context') {
    return 'no_context'
  }
  return 'ok'
}

export function toPublicResponse(
  workCenterId: string,
  range: OeeRange,
  result: OeeOutput,
): OeePublicResponse {
  const aStatus = result.availability.status as FactorStatus
  const pStatus = result.productivity.status as FactorStatus
  const qStatus = result.quality.status as FactorStatus
  const oeeStatus = resolveOeeStatus(aStatus, pStatus, qStatus)

  const oeeRatio =
    oeeStatus === 'ok'
      ? result.availability.ratio * result.productivity.ratio * result.quality.ratio
      : 0

  const { availability, productivity, quality } = result
  return {
    workCenterId,
    range: { from: range.from.toISOString(), to: range.to.toISOString() },
    availability: {
      percentage: toPercentage(availability.ratio),
      status: aStatus,
      diagnostics: [],
      ratio: availability.ratio,
      figures: {
        plannedMs: availability.oeeEligibleTimeMs,
        runMs: availability.effectiveRunTimeMs,
        downtimeMs: availability.oeeAffectingStopMs,
        excludedStopMs: availability.nonEffectiveStopMs,
      },
    },
    productivity: {
      percentage: toPercentage(productivity.ratio),
      status: pStatus,
      diagnostics: productivity.jobOrders
        .filter(jo => jo.notCalculable)
        .map(() => ({ code: 'no_production_total' as const, severity: 'warning' as const })),
      ratio: productivity.ratio,
      figures: {
        actualOutput: productivity.actualOutput,
        idealOutput: productivity.effectiveTargetOutput,
        jobs: productivity.jobOrders.map(jo => ({
          jobOrderId: jo.jobOrderId,
          runMs: jo.productionRunMs,
          ratio: jo.ratio,
          actualOutput: jo.actualOutput,
          idealOutput: jo.effectiveTargetOutput,
        })),
      },
    },
    quality: {
      percentage: toPercentage(quality.ratio),
      status: qStatus,
      diagnostics: quality.diagnostics,
      ratio: quality.ratio,
      figures: {
        total: quality.total,
        good: quality.good,
        oeeScrap: quality.oeeAffectingScrap,
        excludedScrap: quality.excludedScrap,
      },
    },
    oee: {
      percentage: toPercentage(oeeRatio),
      status: oeeStatus,
      diagnostics: [],
      ratio: oeeRatio,
    },
    diagnostics: [],
  }
}

// The answer for a named shift that does not exist: no range, nothing ran
export function noContextResponse(workCenterId: string): OeePublicResponse {
  const factor = <Figures>(figures: Figures) => ({
    percentage: 0,
    status: 'no_context' as const,
    diagnostics: [],
    ratio: 0,
    figures,
  })
  return {
    workCenterId,
    range: null,
    availability: factor({ plannedMs: 0, runMs: 0, downtimeMs: 0, excludedStopMs: 0 }),
    productivity: factor({ actualOutput: 0, idealOutput: 0, jobs: [] }),
    quality: factor({ total: 0, good: 0, oeeScrap: 0, excludedScrap: 0 }),
    oee: { percentage: 0, status: 'no_context', diagnostics: [], ratio: 0 },
    diagnostics: [],
  }
}

// ── Telemetry windows ─────────────────────────────────────────────────────────

export const windowKey = (w: SummaryWindow): string => `${w.from.getTime()}-${w.to.getTime()}`

// The tag a work center's output is read from: its counter when count based, else its speed tag
export function measuredTag(
  workCenter: WorkCenterSnapshot,
): { tagId: string; kind: 'produced' | 'speed' } | null {
  const tagId =
    workCenter.productivityMode === 'count_based'
      ? workCenter.tagBindings?.productionCounterTagId
      : workCenter.tagBindings?.speedTagId
  if (!tagId) return null
  return { tagId, kind: workCenter.productivityMode === 'count_based' ? 'produced' : 'speed' }
}

export const TAG_KIND_MISMATCH = 'error.tag_kind_mismatch'

// The tag bound for the work center's productivity mode is of another kind, such as a speed tag on a
// count-based work center. A fault of the binding that lasts until it is changed, not an outage; the
// cause is telemetry's code, such as historian.counter_only.
export function tagKindMismatch(code: string): CustomError {
  const err = new CustomError(409, TAG_KIND_MISMATCH)
  err.cause = code
  return err
}

export const isTagKindMismatch = (error: unknown): boolean =>
  error instanceof CustomError && error.message === TAG_KIND_MISMATCH

function lookup(
  telemetry: TelemetryFacts,
  windows: SummaryWindow[],
): Array<ProducedSummaryWindow | SpeedSummaryWindow> | null {
  if (telemetry.failure !== undefined) throw telemetry.failure
  // Telemetry answers an item error only when the tag cannot give what was asked of it
  if (telemetry.error) throw tagKindMismatch(telemetry.error)
  if (!telemetry.measured) return null
  const measured = telemetry.measured
  return windows.map(w => {
    const found = measured.get(windowKey(w))
    if (!found) throw new Error(`Telemetry window ${windowKey(w)} was not loaded`)
    return found
  })
}

function producedSummaryOf(
  telemetry: TelemetryFacts,
  windows: SummaryWindow[],
): ProducedSummary | null {
  const found = lookup(telemetry, windows) as ProducedSummaryWindow[] | null
  if (!found) return null
  return { windows: found, total: found.reduce((sum, w) => sum + w.value, 0) }
}

function speedSummaryOf(telemetry: TelemetryFacts, windows: SummaryWindow[]): SpeedSummary | null {
  const found = lookup(telemetry, windows) as SpeedSummaryWindow[] | null
  if (!found) return null
  const durationMs = found.reduce((sum, w) => sum + w.durationMs, 0)
  const valueArea = found.reduce((sum, w) => sum + w.valueArea, 0)
  return {
    windows: found,
    total: {
      durationMs,
      valueArea,
      timeWeightedAverage: durationMs > 0 ? valueArea / durationMs : 0,
    },
  }
}

type Bucket = OeeRange & { label: string | null; outsideShifts?: boolean }

function bucketRanges(request: PassRequest): Bucket[] | null {
  const { step } = request
  if (step === null) return null
  const range = { from: request.from, to: request.to, end: request.end, live: false }
  if (step === 'hour' || step === 'day') {
    return bucketsOf(range, step).map(b => ({ ...b, label: null }))
  }
  if (step === 'shift') return shiftBuckets(request.shiftOccurrences ?? [], range)
  // The grid's cells cut to the pass's own period, so work centers whose periods start at different
  // times share the bucket edges of one grid
  const origin = step.origin ?? request.from
  const stepMs = step.seconds * 1000
  const count = Math.max(1, Math.ceil((request.end.getTime() - origin.getTime()) / stepMs))
  const gridEnd = new Date(origin.getTime() + count * stepMs)
  return fixedBuckets(origin, gridEnd, request.to, count)
    .filter(b => b.to.getTime() > request.from.getTime())
    .map(b => ({
      from: b.from.getTime() < request.from.getTime() ? request.from : b.from,
      to: b.to,
      label: null,
    }))
}

const normalized = (f: WindowFacts, range: OeeRange): NormalizeOutput =>
  normalize({
    range,
    jobOrderWindows: f.jobWindows,
    planned: f.planned,
    unplanned: f.unplanned,
    nonOeeReasonIds: f.nonOeeReasonIds,
    microStopReasonId: f.microStopReasonId,
  })

// The windows of a job's time inside a range, split where its standard changes
function grossWindows(f: WindowFacts, jobs: JobWindow[], range: OeeRange): SummaryWindow[] {
  return jobs.flatMap(jw => {
    const inside = clip(jw, { start: range.from, end: range.to })
    if (!inside) return []
    return splitAtStandards(
      [{ from: inside.start, to: inside.end }],
      f.standards[jw.jobOrderId] ?? [],
    )
  })
}

const measurable = (f: WindowFacts): boolean =>
  f.workCenter !== null && f.workCenter.type !== 'virtual' && measuredTag(f.workCenter) !== null

/**
 * The telemetry windows computeOee reads over a range: the productivity windows of the policy's
 * output mode and, in net_run_segments, the whole job windows its quality reads. None without a
 * job order in the range.
 */
export function oeeWindows(f: WindowFacts, range: OeeRange): SummaryWindow[] {
  if (!measurable(f)) return []
  const n = normalized(f, range)
  const windows = n.clippedJobWindows.flatMap(jw =>
    splitAtStandards(
      actualOutputWindowsForJo(jw, n.productionRunWindows, f.policy.actualOutputWindowMode),
      f.standards[jw.jobOrderId] ?? [],
    ),
  )
  if (f.policy.actualOutputWindowMode === 'net_run_segments') {
    windows.push(...grossWindows(f, n.clippedJobWindows, range))
  }
  return windows
}

// The latest speed shows on the pass of a speed-measured work center with a job order in its period
export function readsSpeed(f: WindowFacts, request: PassRequest): boolean {
  const tag = f.workCenter && measuredTag(f.workCenter)
  return (
    tag?.kind === 'speed' &&
    f.jobWindows.some(
      w => w.start.getTime() < request.to.getTime() && w.end.getTime() > request.from.getTime(),
    )
  )
}

/**
 * Every telemetry window a pass reads: the whole period and each bucket, with the OEE windows when
 * the variant is `full`, and the running job's time since its start. loadContexts asks telemetry
 * exactly these; computePass reads them by windowKey.
 */
export function telemetryWindows(f: WindowFacts, request: PassRequest): SummaryWindow[] {
  if (!measurable(f)) return []

  const windows = new Map<string, SummaryWindow>()
  const add = (list: SummaryWindow[]) => {
    for (const w of list) windows.set(windowKey(w), w)
  }

  const pass = { from: request.from, to: request.to }
  const passJobs = normalized(f, pass).clippedJobWindows
  for (const range of [pass, ...(bucketRanges(request) ?? [])]) {
    if (request.variant === 'full') add(oeeWindows(f, range))
    add(grossWindows(f, passJobs, range))
  }

  const running = f.runningJob
  if (running && running.startTime.getTime() < request.to.getTime()) {
    add(
      splitAtStandards(
        [{ from: running.startTime, to: request.to }],
        f.standards[running.jobOrderId] ?? [],
      ),
    )
  }
  return [...windows.values()]
}

// ── OEE ───────────────────────────────────────────────────────────────────────

function computableWorkCenter(ctx: Pick<OeeContext, 'workCenter'>): WorkCenterSnapshot {
  if (!ctx.workCenter) throw new CustomError(404, 'error.not_found')
  if (ctx.workCenter.type === 'virtual') {
    throw new CustomError(400, 'error.virtual_work_center_not_supported_here')
  }
  return ctx.workCenter
}

/** The availability, productivity and quality of the work center over the range. */
export function computeOee(ctx: OeeContext, range: OeeRange): OeeOutput {
  const workCenter = computableWorkCenter(ctx)
  const { policy } = ctx
  const jobOrders = ctx.jobWindows.filter(
    w => w.start.getTime() < range.to.getTime() && w.end.getTime() > range.from.getTime(),
  )

  if (jobOrders.length === 0) {
    const noContextAvailability = calculateAvailability({
      clippedJobWindows: [],
      calculationStops: [],
    })
    const noContextProductivity = calculateProductivity({
      jobOrders: [],
      clippedJobWindows: [],
      productionRunWindows: [],
      productStandardsByJobOrderId: {},
      quantityAdjustmentsByJobOrderId: {},
      producedSummaryByTagId: {},
      speedSummaryByTagId: {},
      productivityMode: workCenter.productivityMode ?? 'count_based',
      productionCounterTagId: workCenter.tagBindings?.productionCounterTagId,
      speedTagId: workCenter.tagBindings?.speedTagId,
      actualOutputWindowMode: policy.actualOutputWindowMode,
      productivityAggregationMode: policy.productivityAggregationMode,
      allowProductivityOver100: policy.allowProductivityOver100,
    })
    const noContextQuality = calculateQuality({
      grossProducedAcrossExecution: 0,
      quantityAdjustmentSum: 0,
      scrapEntriesByJobOrder: [],
      nonOeeReasonIds: new Set(),
      knownReasonIds: new Set(),
    })
    return {
      availability: noContextAvailability,
      productivity: noContextProductivity,
      quality: noContextQuality,
    }
  }

  const { clippedJobWindows, calculationStops, productionRunWindows } = normalized(ctx, range)

  const availability = calculateAvailability({ clippedJobWindows, calculationStops })

  const isCountBased = workCenter.productivityMode === 'count_based'
  const productionCounterTagId = workCenter.tagBindings?.productionCounterTagId
  const speedTagId = workCenter.tagBindings?.speedTagId
  const standardsOf = (jobOrderId: string) => ctx.standards[jobOrderId] ?? []

  // Every measurement converts with the standard valid at its time
  const allActualWindows: SummaryWindow[] = []
  for (const jw of clippedJobWindows) {
    allActualWindows.push(
      ...splitAtStandards(
        actualOutputWindowsForJo(jw, productionRunWindows, policy.actualOutputWindowMode),
        standardsOf(jw.jobOrderId),
      ),
    )
  }
  const sortedWindows = [...allActualWindows].sort((a, b) => a.from.getTime() - b.from.getTime())

  const producedSummaryResult =
    isCountBased && productionCounterTagId && sortedWindows.length > 0
      ? producedSummaryOf(ctx.telemetry, sortedWindows)
      : null
  const speedSummaryResult =
    !isCountBased && speedTagId && sortedWindows.length > 0
      ? speedSummaryOf(ctx.telemetry, sortedWindows)
      : null

  const producedSummaryByTagId: Record<string, ProducedSummary> = {}
  if (producedSummaryResult && productionCounterTagId) {
    producedSummaryByTagId[productionCounterTagId] = producedSummaryResult
  }
  const speedSummaryByTagId: Record<string, SpeedSummary> = {}
  if (speedSummaryResult && speedTagId) {
    speedSummaryByTagId[speedTagId] = speedSummaryResult
  }

  const productivity = calculateProductivity({
    jobOrders,
    clippedJobWindows,
    productionRunWindows,
    productStandardsByJobOrderId: ctx.standards,
    quantityAdjustmentsByJobOrderId: ctx.quantityAdjustmentsByJobOrderId,
    producedSummaryByTagId,
    speedSummaryByTagId,
    productivityMode: workCenter.productivityMode ?? 'count_based',
    productionCounterTagId,
    speedTagId,
    actualOutputWindowMode: policy.actualOutputWindowMode,
    productivityAggregationMode: policy.productivityAggregationMode,
    allowProductivityOver100: policy.allowProductivityOver100,
  })

  // In execution_span the productivity windows are the job windows, so its output gives the gross.
  // In net_run_segments they leave out the stops, while quality counts the whole job window
  // (production during a stop still happened), read over the full job windows.
  const grossProducedPerJo: Record<string, number> = {}
  if (policy.actualOutputWindowMode === 'net_run_segments') {
    const joWindows = clippedJobWindows.flatMap(jw =>
      splitAtStandards([{ from: jw.start, to: jw.end }], standardsOf(jw.jobOrderId)),
    )
    const joProducedResult =
      isCountBased && productionCounterTagId && joWindows.length > 0
        ? producedSummaryOf(ctx.telemetry, joWindows)
        : null
    const joSpeedResult =
      !isCountBased && speedTagId && joWindows.length > 0
        ? speedSummaryOf(ctx.telemetry, joWindows)
        : null

    // A JO whose standard cannot convert its measurements is already not calculable in
    // productivity, and quality skips it (filtered by !jo.notCalculable), so its 0 is never summed.
    for (const jw of clippedJobWindows) {
      const fullWindow = [{ from: jw.start, to: jw.end }]
      const standards = standardsOf(jw.jobOrderId)
      let gross: number | null = 0
      if (joProducedResult) gross = countedOutput(fullWindow, standards, joProducedResult)
      else if (joSpeedResult) gross = speedOutput(fullWindow, standards, joSpeedResult)
      grossProducedPerJo[jw.jobOrderId] = gross ?? 0
    }
  } else {
    for (const jo of productivity.jobOrders) {
      if (!jo.notCalculable) {
        grossProducedPerJo[jo.jobOrderId] = jo.actualOutput - jo.quantityAdjustment
      }
    }
  }

  const scrapEntriesByJo = clippedJobWindows.map(jw => {
    const entries = (ctx.scrapEntriesByJobOrderId[jw.jobOrderId] ?? []).map(e => ({
      amount: e.amount,
      reasonId: e.reasonId,
      startTime: new Date(e.startTime),
      endTime: new Date(e.endTime),
    }))
    return { clippedJobOrderWindow: { start: jw.start, end: jw.end }, entries }
  })

  let grossProducedAcrossExecution = 0
  let quantityAdjustmentSum = 0
  for (const jo of productivity.jobOrders) {
    if (!jo.notCalculable) {
      grossProducedAcrossExecution += grossProducedPerJo[jo.jobOrderId] ?? 0
      quantityAdjustmentSum += jo.quantityAdjustment
    }
  }

  const quality = calculateQuality({
    grossProducedAcrossExecution,
    quantityAdjustmentSum,
    scrapEntriesByJobOrder: scrapEntriesByJo,
    nonOeeReasonIds: ctx.nonOeeReasonIds,
    knownReasonIds: ctx.knownReasonIds,
  })

  return { availability, productivity, quality }
}

function headlineOf(output: OeeOutput): OeeHeadline {
  const { availability, productivity, quality } = output
  const status = resolveOeeStatus(availability.status, productivity.status, quality.status)
  return {
    status,
    oee: status === 'ok' ? availability.ratio * productivity.ratio * quality.ratio : 0,
    availability: availability.ratio,
    productivity: productivity.ratio,
    quality: quality.ratio,
  }
}

// Each job's ratio is capped at 1 when the policy forbids productivity over 100% (spec §3.3). A job
// whose productivity cannot be calculated is left out: its ratio 0 would be a loss nobody made, so
// its run time leaves the plant's productivity weights (Ruling 59).
function compositionOf(output: OeeOutput, policy: IPerformanceRuntimePolicy): OeeComposition {
  const calculable = output.productivity.jobOrders.filter(j => !j.notCalculable)
  return {
    plannedMs: output.availability.oeeEligibleTimeMs,
    runMs: output.availability.effectiveRunTimeMs,
    jobs: calculable.map(j => ({
      runMs: j.productionRunMs,
      ratio: !policy.allowProductivityOver100 && j.ratio > 1 ? 1 : j.ratio,
    })),
    notCalculableJobs: output.productivity.jobOrders.length - calculable.length,
    quality: { status: output.quality.status, ratio: output.quality.ratio },
  }
}

// ── Production ────────────────────────────────────────────────────────────────

const MINUTE_MS = 60_000

// Output of the windows in product units; 0 when nothing can be read or converted
function outputOf(
  ctx: OeeContext,
  workCenter: WorkCenterSnapshot,
  windows: SummaryWindow[],
  standards: ProductStandardTimeline[],
): number {
  const tag = measuredTag(workCenter)
  const split = splitAtStandards(windows, standards)
  if (!tag || split.length === 0) return 0
  if (tag.kind === 'produced') {
    const summary = producedSummaryOf(ctx.telemetry, split)
    return summary ? (countedOutput(windows, standards, summary) ?? 0) : 0
  }
  const summary = speedSummaryOf(ctx.telemetry, split)
  return summary ? (speedOutput(windows, standards, summary) ?? 0) : 0
}

// The plan of planned intervals: each standard's rate × the minutes it is valid in them
function planOf(intervals: Interval[], standards: ProductStandardTimeline[]) {
  let plan = 0
  let planMinutes = 0
  for (const interval of intervals) {
    for (const segment of splitAtBoundaries(interval.start, interval.end, standards)) {
      const minutes = (segment.end.getTime() - segment.start.getTime()) / MINUTE_MS
      const rate = segment.standard.idealOutputPerMinute
      plan += rate * minutes
      if (rate > 0) planMinutes += minutes
    }
  }
  return { plan, planMinutes }
}

const sumMs = (intervals: Interval[]) =>
  intervals.reduce((sum, i) => sum + i.end.getTime() - i.start.getTime(), 0)

type RangeFigures = Omit<ProductionFigures, 'jobProduced' | 'planToEnd' | 'planToEndUom' | 'speed'>

/**
 * The production of the pass's job orders inside a range of the pass. An adjustment falls in the
 * range that holds its time, the range's end belonging to it only when it is the pass's end, so the
 * buckets add up to the pass; a scrap entry is split by overlap, as the OEE quality splits it.
 */
function productionOf(
  ctx: OeeContext,
  workCenter: WorkCenterSnapshot,
  passJobs: UnitJobWindow[],
  plannedStops: Interval[],
  range: OeeRange,
  closedEnd: boolean,
): RangeFigures {
  const figures: RangeFigures = {
    produced: 0,
    good: 0,
    scrap: 0,
    adjustments: 0,
    plan: 0,
    plannedSeconds: 0,
    byUom: {},
  }
  const fromMs = range.from.getTime()
  const toMs = range.to.getTime()

  for (const jw of passJobs) {
    const standards = ctx.standards[jw.jobOrderId] ?? []
    const inside = clip(jw, { start: range.from, end: range.to })

    let produced = 0
    let scrap = 0
    let planned = { plan: 0, planMinutes: 0 }
    let plannedMs = 0
    if (inside) {
      const plannedTime = subtractOne(inside, plannedStops)
      plannedMs = sumMs(plannedTime)
      planned = planOf(plannedTime, standards)
      produced = outputOf(ctx, workCenter, [{ from: inside.start, to: inside.end }], standards)
      for (const entry of ctx.scrapEntriesByJobOrderId[jw.jobOrderId] ?? []) {
        const entryStart = new Date(entry.startTime).getTime()
        const entryEnd = new Date(entry.endTime).getTime()
        const overlapMs =
          Math.min(entryEnd, inside.end.getTime()) - Math.max(entryStart, inside.start.getTime())
        if (overlapMs > 0) scrap += entry.amount * (overlapMs / (entryEnd - entryStart))
      }
    }

    let adjustments = 0
    let anyAdjustment = false
    for (const a of ctx.quantityAdjustmentsByJobOrderId[jw.jobOrderId] ?? []) {
      const t = new Date(a.time).getTime()
      const inJob = t >= jw.start.getTime() && t <= jw.end.getTime()
      const inRange = t >= fromMs && (t < toMs || (closedEnd && t === toMs))
      if (inJob && inRange) {
        adjustments += a.amount
        anyAdjustment = true
      }
    }
    if (!inside && !anyAdjustment) continue

    const good = produced + adjustments - scrap
    figures.produced += produced
    figures.good += good
    figures.scrap += scrap
    figures.adjustments += adjustments
    figures.plan += planned.plan
    figures.plannedSeconds += plannedMs / 1000

    const key = jw.uom ?? ''
    const unit = figures.byUom[key] ?? { good: 0, plan: 0, scrap: 0, planMinutes: 0 }
    unit.good += good
    unit.plan += planned.plan
    unit.scrap += scrap
    unit.planMinutes += planned.planMinutes
    figures.byUom[key] = unit
  }
  return figures
}

// ── Timeline ──────────────────────────────────────────────────────────────────

// The state over the period as contiguous segments: a planned stop before an unplanned one, as the
// normalizer decides, then a running job order, else idle
function timelineOf(n: NormalizeOutput, range: OeeRange): TimelineSegment[] {
  const jobs = n.clippedJobWindows
  const planned = n.calculationStops.filter(s => s.source === 'planned')
  const unplanned = n.calculationStops.filter(s => s.source === 'unplanned')
  const fromMs = range.from.getTime()
  const toMs = range.to.getTime()
  const edges = [
    ...new Set(
      [range.from, range.to, ...jobs.flatMap(j => [j.start, j.end])]
        .concat(n.calculationStops.flatMap(s => [s.start, s.end]))
        .map(d => d.getTime())
        .filter(t => t >= fromMs && t <= toMs),
    ),
  ].sort((a, b) => a - b)

  const segments: Array<Omit<TimelineSegment, 'from' | 'to'> & { from: number; to: number }> = []
  for (let i = 0; i + 1 < edges.length; i++) {
    const a = edges[i] as number
    const b = edges[i + 1] as number
    const covers = (s: { start: Date; end: Date }) => s.start.getTime() <= a && s.end.getTime() >= b
    const job = jobs.find(covers)
    const plannedStop = planned.find(covers)
    const unplannedStop = unplanned.find(covers)
    const kind: StateValue = plannedStop
      ? 'planned_stop'
      : unplannedStop
        ? 'unplanned_stop'
        : job
          ? 'running'
          : 'idle'
    const reasonId = (plannedStop ?? unplannedStop)?.reasonId ?? null
    const jobOrderId = job?.jobOrderId ?? null

    const last = segments.at(-1)
    if (
      last &&
      last.kind === kind &&
      last.reasonId === reasonId &&
      last.jobOrderId === jobOrderId
    ) {
      last.to = b
    } else {
      segments.push({ kind, from: a, to: b, reasonId, jobOrderId })
    }
  }
  return segments.map(s => ({
    ...s,
    from: new Date(s.from).toISOString(),
    to: new Date(s.to).toISOString(),
  }))
}

// ── The pass ──────────────────────────────────────────────────────────────────

/**
 * One pass from its loaded context, with no I/O and no clock: the OEE, the production figures, the
 * timeline and the buckets. Each bucket's OEE is the OEE of that bucket alone; the buckets'
 * production adds up to the pass's.
 */
export function computePass(ctx: OeeContext, request: PassRequest): PassResult {
  const workCenter = computableWorkCenter(ctx)
  const range = { from: request.from, to: request.to }
  const full = request.variant === 'full'

  const output = full ? computeOee(ctx, range) : null
  const n = normalized(ctx, range)
  const passJobs = n.clippedJobWindows as UnitJobWindow[]
  const plannedStops = mergeIntervals(n.calculationStops.filter(s => s.source === 'planned'))
  // A day or a shift of the production chart is a piece of a longer range, read beside the next one:
  // an adjustment on the boundary belongs to the piece that starts there, never to both
  const piece =
    request.variant === 'production' && (request.step === 'day' || request.step === 'shift')
  const passFigures = productionOf(ctx, workCenter, passJobs, plannedStops, range, !piece)

  const running = ctx.runningJob
  const runningBeforeTo = running && running.startTime.getTime() < request.to.getTime()
  const runningStandards = running ? (ctx.standards[running.jobOrderId] ?? []) : []
  const jobProduced = runningBeforeTo
    ? outputOf(ctx, workCenter, [{ from: running.startTime, to: request.to }], runningStandards)
    : null
  const planToEnd = runningBeforeTo
    ? request.end.getTime() > request.to.getTime()
      ? planOf(
          subtractOne({ start: request.to, end: request.end }, mergeIntervals(ctx.upcomingPlanned)),
          runningStandards,
        ).plan
      : 0
    : null
  const speed = readsSpeed(ctx, request) ? ctx.telemetry.latest : null

  const buckets =
    bucketRanges(request)?.map((bucket): PassBucket => {
      const bucketOutput = full ? computeOee(ctx, bucket) : null
      const closedEnd = !piece && bucket.to.getTime() === request.to.getTime()
      return {
        from: bucket.from.toISOString(),
        to: bucket.to.toISOString(),
        label: bucket.label,
        ...(bucket.outsideShifts !== undefined && { outsideShifts: bucket.outsideShifts }),
        oee: bucketOutput && headlineOf(bucketOutput),
        composition: bucketOutput && compositionOf(bucketOutput, ctx.policy),
        production: {
          byUom: productionOf(ctx, workCenter, passJobs, plannedStops, bucket, closedEnd).byUom,
        },
        detail: bucketOutput && toPublicResponse(request.workCenterId, bucket, bucketOutput),
      }
    }) ?? null

  return {
    summary: {
      oee: output && headlineOf(output),
      composition: output && compositionOf(output, ctx.policy),
      production: {
        ...passFigures,
        jobProduced,
        planToEnd,
        planToEndUom: runningBeforeTo ? (running.uom ?? '') : null,
        speed,
      },
      from: request.from.toISOString(),
      to: request.to.toISOString(),
    },
    timeline: full ? timelineOf(n, range) : null,
    buckets,
    detail: output && toPublicResponse(request.workCenterId, range, output),
  }
}
