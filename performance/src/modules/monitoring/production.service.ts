import { CustomError } from '@mes/core'
import {
  getShiftOccurrences,
  getShifts,
  type ShiftOccurrence,
} from '../../lib/internal-api/shift.client.js'
import * as workCenterClient from '../../lib/internal-api/work-center.client.js'
import { timeSection } from '../../lib/request-metrics.js'
import type {
  PassBucket,
  PassRequest,
  PassStep,
  PassSummary,
  UnitFigures,
} from '../oee/oee.compute.js'
import { getPasses, isKeptPass, type PassRead, passBatches } from '../oee/pass.cache.js'
import { excludedOf, logFailure } from './failure-log.js'
import type { ProductionRange } from './production.validators.js'
import {
  type Bucket,
  bucketsOf,
  fixedBuckets,
  type MonitoringRange,
  plantMidnightOf,
  resolveRange,
} from './range.js'

const UNAVAILABLE = 'monitoring.section_unavailable'

// currentShift is drawn in this many equal steps, whatever the shifts' lengths (spec §3.2)
const SHIFT_STEPS = 24

export type ProductionStep = { kind: 'time'; seconds: number } | { kind: 'day' } | { kind: 'shift' }

export interface ChartBucket {
  from: string
  to: string
  label: string | null
  // The shift step's buckets only: true for a part no shift occurrence covers (Ruling 57)
  outsideShifts?: boolean
  good: number
  plan: number
  scrap: number
}

export interface ChartTotals {
  good: number
  plan: number
  scrap: number
  planMinutes: number
  planAtEnd: number | null
  forecastAtEnd: number | null
}

export interface ChartSeries {
  // null for job orders whose unit cannot be found
  uom: string | null
  buckets: ChartBucket[]
  totals: ChartTotals
}

export interface ProductionAnswer {
  range: { name: ProductionRange; from: string; to: string; end: string } | null
  step: ProductionStep | null
  series: ChartSeries[]
  asOf: string | null
  // The work centers left out because their own pass failed, one entry per code
  errors: Array<{ part: 'production'; code: string; workCenterIds: string[] }>
}

type LabelledBucket = Bucket & { label: string | null; outsideShifts?: boolean }

// What one request reads: the plant's period, each work center's production pass, and the plant's
// buckets. A shift step has none of its own: they are the work centers' occurrences.
interface ChartPlan {
  range: MonitoringRange
  step: ProductionStep
  requests: PassRequest[]
  buckets: LabelledBucket[] | null
}

/**
 * The passes each range reads:
 * - currentShift: each work center with a shift now, over its own shift, on one grid of 24 steps
 *   from the earliest current-shift start to the latest end; none without a shift now;
 * - today: plant hours over the same period for every work center;
 * - last30Days: each closed plant day as a kept pass, and the day running as today's pass;
 * - last7Days: each work center's own shift occurrences and the parts of the range they leave
 *   uncovered, read for the range's from and to, as kept pieces and the live one (weekPieces).
 */
async function chartPlan(
  name: ProductionRange,
  ids: string[],
  now: Date,
): Promise<ChartPlan | null> {
  if (name === 'currentShift') {
    const shifts = await getShifts(ids, now)
    const own = ids.flatMap(id => {
      const range = resolveRange('currentShift', now, shifts[id] ?? null)
      return range ? [{ id, range }] : []
    })
    const first = own[0]
    if (!first) return null
    const from = new Date(Math.min(...own.map(o => o.range.from.getTime())))
    const end = new Date(Math.max(...own.map(o => o.range.end.getTime())))
    const { to } = first.range
    const seconds = (end.getTime() - from.getTime()) / SHIFT_STEPS / 1000
    return {
      range: { from, to, end, live: true },
      step: { kind: 'time', seconds },
      requests: own.map(({ id, range }) => ({
        workCenterId: id,
        from: range.from,
        to: range.to,
        end: range.end,
        step: { seconds, origin: from },
        variant: 'production',
      })),
      buckets: fixedBuckets(from, end, to, SHIFT_STEPS).map(b => ({ ...b, label: null })),
    }
  }

  const range = resolveRange(name, now, null) as MonitoringRange
  const over = (workCenterId: string, step: PassStep): PassRequest => ({
    workCenterId,
    from: range.from,
    to: range.to,
    end: range.end,
    step,
    variant: 'production',
  })
  if (name === 'last7Days') {
    const occurrences = ids.length > 0 ? await getShiftOccurrences(ids, range.from, range.to) : {}
    return {
      range,
      step: { kind: 'shift' },
      requests: ids.flatMap(id => weekPieces(id, occurrences[id] ?? [], range)),
      buckets: null,
    }
  }
  if (name === 'last30Days') {
    const days = bucketsOf(range, 'day')
    const today = resolveRange('today', now, null) as MonitoringRange
    return {
      range,
      step: { kind: 'day' },
      requests: ids.flatMap(id => [
        // Each closed plant day, kept until it leaves the 30 days (closed-period figures spec, 3)
        ...days
          .filter(d => d.to.getTime() <= today.from.getTime())
          .map(
            (d): PassRequest => ({
              workCenterId: id,
              from: d.from,
              to: d.to,
              end: d.to,
              step: 'day',
              variant: 'production',
              keepUntil: plantMidnightOf(d.from, 30),
            }),
          ),
        // The day running is the today chart's own pass, so the two charts share it
        { ...over(id, 'hour'), from: today.from, to: today.to, end: today.end },
      ]),
      buckets: days.map(b => ({ ...b, label: null })),
    }
  }
  const step = 'hour'
  return {
    range,
    step: { kind: 'time', seconds: 3600 },
    requests: ids.map(id => over(id, step)),
    buckets: bucketsOf(range, step).map(b => ({ ...b, label: null })),
  }
}

/**
 * A work center's 7 days as pieces: each shift occurrence, and the time between two, so production
 * outside shifts still counts in the totals; a piece begun before the range is cut at its start. An
 * ended piece is kept until it leaves the range, the plant midnight seven days after the day it starts
 * in (a piece cut at the range's start goes at the next midnight). The piece holding now is live: it
 * ends with its occurrence, or, after the last occurrence, with the range.
 */
function weekPieces(
  workCenterId: string,
  occurrences: ShiftOccurrence[],
  range: MonitoringRange,
): PassRequest[] {
  const pieces: PassRequest[] = []
  const add = (from: Date, end: Date, occurrence: ShiftOccurrence | null) => {
    const to = end.getTime() < range.to.getTime() ? end : range.to
    if (to.getTime() <= from.getTime()) return
    const closed = end.getTime() <= range.to.getTime()
    pieces.push({
      workCenterId,
      from,
      to,
      end: closed ? to : end,
      step: 'shift',
      shiftOccurrences: occurrence ? [occurrence] : [],
      variant: 'production',
      ...(closed ? { keepUntil: plantMidnightOf(from, 7) } : {}),
    })
  }
  let cursor = range.from
  const sorted = [...occurrences].sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime())
  for (const occurrence of sorted) {
    const start = occurrence.startedAt.getTime() > cursor.getTime() ? occurrence.startedAt : cursor
    if (start.getTime() >= range.to.getTime()) break
    if (start.getTime() > cursor.getTime()) add(cursor, start, null)
    add(start, occurrence.endsAt, occurrence)
    if (occurrence.endsAt.getTime() > cursor.getTime()) cursor = occurrence.endsAt
  }
  if (cursor.getTime() < range.to.getTime()) add(cursor, range.end, null)
  return pieces
}

type ChartPass = { summary: PassSummary; buckets: PassBucket[] }

type UnitSums = { totals: UnitFigures & { toEnd: number }; buckets: Map<string, UnitFigures> }

const zero = (): UnitFigures => ({ good: 0, plan: 0, scrap: 0, planMinutes: 0 })

const add = (into: UnitFigures, figures: UnitFigures) => {
  into.good += figures.good
  into.plan += figures.plan
  into.scrap += figures.scrap
  into.planMinutes += figures.planMinutes
}

/**
 * The sums of one chart, which its passes are added into a batch at a time, so a long range holds
 * only one batch's passes (passBatches); series() then gives one series per unit. Each work center's
 * buckets go into the plant bucket holding their start; the totals come from the passes' whole
 * periods. A shift step has no plant buckets of its own: they are the work centers' distinct steps,
 * by start, label and whether they lie outside the shifts, in time order. Work centers' steps outside
 * the shifts that start at the same time on the same plant date are one, as their occurrences of one
 * shift are. The end of the period is planned for currentShift only. Steps outside the shifts with
 * nothing in any unit are left out of every series.
 */
function seriesSums(plan: ChartPlan, withEnd: boolean) {
  // A shift step's plant buckets, as the passes bring them
  const steps = new Map<string, LabelledBucket>()
  const keyOf = (b: PassBucket): string => {
    if (plan.buckets === null) {
      const outsideShifts = b.outsideShifts === true
      const key = `${b.from}|${b.label}|${outsideShifts}`
      const known = steps.get(key)
      const to = new Date(b.to)
      if (!known) steps.set(key, { from: new Date(b.from), to, label: b.label, outsideShifts })
      else if (to.getTime() > known.to.getTime()) known.to = to
      return key
    }
    const from = Date.parse(b.from)
    const index = plan.buckets.findIndex(p => p.from.getTime() <= from && from < p.to.getTime())
    if (index < 0) throw new Error(`A bucket from ${b.from} lies in no plant bucket`)
    return String(index)
  }

  const units = new Map<string, UnitSums>()
  const unit = (uom: string): UnitSums => {
    const known = units.get(uom)
    if (known) return known
    const created = { totals: { ...zero(), toEnd: 0 }, buckets: new Map<string, UnitFigures>() }
    units.set(uom, created)
    return created
  }

  return {
    add({ summary, buckets }: ChartPass): void {
      const p = summary.production
      for (const [uom, figures] of Object.entries(p.byUom)) add(unit(uom).totals, figures)
      if (withEnd && p.planToEnd !== null && p.planToEndUom !== null) {
        unit(p.planToEndUom).totals.toEnd += p.planToEnd
      }
      for (const bucket of buckets) {
        const key = keyOf(bucket)
        for (const [uom, figures] of Object.entries(bucket.production.byUom)) {
          const sums = unit(uom).buckets
          const known = sums.get(key) ?? zero()
          add(known, figures)
          sums.set(key, known)
        }
      }
    },

    series(): ChartSeries[] {
      const plantBuckets: Array<[string, LabelledBucket]> =
        plan.buckets === null
          ? [...steps].sort(
              ([, a], [, b]) =>
                a.from.getTime() - b.from.getTime() || (a.label ?? '').localeCompare(b.label ?? ''),
            )
          : plan.buckets.map((b, i) => [String(i), b])
      const figuresOf = (sums: UnitSums, key: string) => sums.buckets.get(key) ?? zero()

      // A step outside the shifts whose good, plan and scrap are zero in every unit is left out, such
      // as a night with no job order (Ruling 57); one with plan and no good stays, a loss to see.
      // Every shift occurrence keeps its step, empty or not, as the canvas draws one bar per
      // occurrence.
      const shown = plantBuckets.filter(
        ([key, b]) =>
          b.outsideShifts !== true ||
          [...units.values()].some(sums => {
            const figures = figuresOf(sums, key)
            return figures.good !== 0 || figures.plan !== 0 || figures.scrap !== 0
          }),
      )

      return [...units.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([uom, sums]) => {
          const { totals } = sums
          const planAtEnd = withEnd ? totals.plan + totals.toEnd : null
          return {
            uom: uom === '' ? null : uom,
            buckets: shown.map(([key, b]) => {
              const figures = figuresOf(sums, key)
              return {
                from: b.from.toISOString(),
                to: b.to.toISOString(),
                label: b.label,
                ...(b.outsideShifts !== undefined && { outsideShifts: b.outsideShifts }),
                good: figures.good,
                plan: figures.plan,
                scrap: figures.scrap,
              }
            }),
            totals: {
              good: totals.good,
              plan: totals.plan,
              scrap: totals.scrap,
              planMinutes: totals.planMinutes,
              planAtEnd,
              // No pace to carry forward while nothing is planned yet
              forecastAtEnd:
                planAtEnd !== null && totals.plan > 0
                  ? (planAtEnd * totals.good) / totals.plan
                  : null,
            },
          }
        })
    },
  }
}

/**
 * The plant's production chart over every active physical work center (spec §3.2), from
 * `production` passes with the range's fixed step. The chart is one part: a failed read, or a failed
 * call a pass needed, answers 503 monitoring.section_unavailable, never a chart over part of the
 * plant. A work center whose own pass failed, such as one whose tag cannot measure its mode, is left
 * out of the chart (owner, 2026-11-29), with one { part: 'production', code, workCenterIds } entry per
 * code in `errors`.
 */
export async function readProduction(
  name: ProductionRange,
): Promise<{ answer: ProductionAnswer; workCenters: number }> {
  const now = new Date()
  try {
    return await timeSection('production', async () => {
      const ids = await workCenterClient.getActivePhysicalIds()
      const plan = await chartPlan(name, ids, now)
      if (!plan) {
        return {
          answer: { range: null, step: null, series: [], asOf: null, errors: [] },
          workCenters: ids.length,
        }
      }

      const sums = seriesSums(plan, name === 'currentShift')
      const failed: Array<{ workCenterId: string; error: unknown; outage: boolean }> = []
      // A batch at a time, each taken before the next is asked for (passBatches); the current shift
      // loads in its own lane, the other ranges as history (passLoadOf). An outage fails the chart
      // whole, so the batches after it are never asked for.
      // Both reads share one PassRead: after an outage in either, the other's load, which may be
      // waiting for room, sends no call, and the chart answers at once, within the failed call's
      // deadline (N3).
      const passRead: PassRead = { outage: null }
      const stopped = new Error('The chart met an outage')
      const read = async (requests: PassRequest[], take: (pass: ChartPass) => void) => {
        for (const batch of passBatches(requests)) {
          if (passRead.outage) throw stopped
          const outcomes = await getPasses(batch, ['summary', 'buckets'], passRead)
          for (const request of batch) {
            const outcome = outcomes.get(request)
            if (!outcome) throw new Error('A production pass is missing')
            if (!outcome.ok) {
              failed.push({ workCenterId: request.workCenterId, ...outcome })
              if (outcome.outage) passRead.outage ??= { error: outcome.error }
            } else {
              take({
                summary: outcome.parts.summary as PassSummary,
                buckets: outcome.parts.buckets ?? [],
              })
            }
          }
          if (passRead.outage) throw stopped
        }
      }
      // The kept passes and the others are read side by side, so a refresh reads its closed periods
      // from the store while the period running is computed. The kept ones go into the sums batch by
      // batch; the others, one live pass a work center, wait and go in after them, so the sums add
      // up in one order whichever read ends first.
      const live: ChartPass[] = []
      await Promise.all([
        read(
          plan.requests.filter(r => !isKeptPass(r)),
          pass => live.push(pass),
        ),
        read(plan.requests.filter(isKeptPass), sums.add),
      ]).catch(error => {
        if (error !== stopped) throw error
      })
      for (const pass of live) sums.add(pass)
      const { failure, excluded } = excludedOf(failed)
      if (failure) throw failure.error
      for (const { workCenterIds, cause } of excluded) {
        logFailure(
          'Monitoring production left work centers out',
          { endpoint: 'production', section: 'production', range: name, workCenterIds },
          cause,
        )
      }

      const { range } = plan
      return {
        answer: {
          range: {
            name,
            from: range.from.toISOString(),
            to: range.to.toISOString(),
            end: range.end.toISOString(),
          },
          step: plan.step,
          series: sums.series(),
          asOf: range.to.toISOString(),
          errors: excluded.map(({ code, workCenterIds }) => ({
            part: 'production' as const,
            code,
            workCenterIds,
          })),
        },
        workCenters: ids.length,
      }
    })
  } catch (error) {
    logFailure(
      'Monitoring section failed',
      { endpoint: 'production', section: 'production', range: name },
      error,
    )
    throw new CustomError(503, UNAVAILABLE)
  }
}
