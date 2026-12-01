import {
  findWorkCenterJobs,
  type WorkCenterJobs,
} from '../../lib/internal-api/production.client.js'
import { getShifts } from '../../lib/internal-api/shift.client.js'
import * as workCenterClient from '../../lib/internal-api/work-center.client.js'
import { timeSection } from '../../lib/request-metrics.js'
import type { PassRequest, PassSummary } from '../oee/oee.compute.js'
import { getPasses, type PassLoad, type PassOutcome } from '../oee/pass.cache.js'
import { type Exclusion, excludedOf, logFailure } from './failure-log.js'
import { floorToHalfMinute, type MonitoringRange, resolveRange } from './range.js'
import { deriveState, type StateValue } from './state.js'
import { findMonitoringStops } from './stops.repository.js'
import { groupShifts, type MetaShift } from './work-centers.service.js'

const UNAVAILABLE = 'monitoring.section_unavailable'
const NOT_CALCULABLE = 'monitoring.productivity_not_calculable'

export const PARTS = ['oee', 'states', 'shifts'] as const

export type Part = (typeof PARTS)[number]

// A factor with no weight is null, not 0 (Ruling 60): productivity with no job run time, quality
// with no net run time; the OEE is 0 with no good output (availability or productivity 0), and
// otherwise null when productivity or quality is
export interface PlantRatios {
  status: 'ok' | 'no_context'
  oee: number | null
  availability: number
  productivity: number | null
  quality: number | null
}

export interface PlantOee {
  current: PlantRatios & { asOf: string }
  previous: PlantRatios | null
  workCenterCount: number
}

export type StateCounts = Record<StateValue, number> & {
  total: number
  overrunPlannedStops: number
}

export interface PlantAnswer {
  oee: PlantOee | null
  states: StateCounts | null
  shifts: MetaShift[] | null
  // `workCenterIds` names the work centers a part left out because their own pass failed
  errors: Array<{ part: Part; code: string; workCenterIds?: string[] }>
}

// A read several parts share, started by the first that needs it. The empty handler keeps a
// failure that no part awaits yet from being an unhandled rejection; each part still gets it.
function shared<T>(read: () => Promise<T>): () => Promise<T> {
  let started: Promise<T> | undefined
  return () => {
    if (!started) {
      started = read()
      started.catch(() => {})
    }
    return started
  }
}

/**
 * The plant as one work center, measured in time (spec §3.3), from the work centers' pass
 * summaries:
 * - availability = Σ run ÷ Σ planned;
 * - productivity = Σ (job ratio × job run) ÷ Σ job run, each ratio already capped at 1 when the
 *   policy forbids over 100%, a job that ran without output entering with ratio 0 and one whose
 *   productivity cannot be calculated not entering (Ruling 59);
 * - quality = Σ (quality × net run) ÷ Σ net run, net run being the same Σ (ratio × run), so that
 *   OEE = A × P × Q = good output time ÷ planned time.
 * Productivity is null when Σ job run is 0 and quality when Σ net run is 0: nothing ran to weigh
 * them, and 0% would read as bad production. The OEE is 0 when availability or productivity is 0,
 * as there is no good output; A × P × Q when all three are numbers; and null otherwise (Ruling 60).
 * A work center with no planned time (no job order in its shift) adds nothing to any sum and is not
 * counted; with none left the status is no_context.
 */
export function composePlant(summaries: PassSummary[]): {
  ratios: PlantRatios
  workCenterCount: number
} {
  let plannedMs = 0
  let runMs = 0
  let jobRunMs = 0
  let netRunMs = 0
  let goodRunMs = 0
  let workCenterCount = 0
  for (const { composition } of summaries) {
    if (!composition || composition.plannedMs <= 0) continue
    workCenterCount++
    plannedMs += composition.plannedMs
    runMs += composition.runMs
    let net = 0
    for (const j of composition.jobs) {
      jobRunMs += j.runMs
      net += j.ratio * j.runMs
    }
    netRunMs += net
    goodRunMs += composition.quality.ratio * net
  }
  if (workCenterCount === 0) {
    return {
      ratios: { status: 'no_context', oee: 0, availability: 0, productivity: null, quality: null },
      workCenterCount,
    }
  }
  const availability = runMs / plannedMs
  const productivity = jobRunMs > 0 ? netRunMs / jobRunMs : null
  const quality = netRunMs > 0 ? goodRunMs / netRunMs : null
  // No good output when nothing ran or nothing made counted: 0, whatever quality is
  const oee =
    availability === 0 || productivity === 0
      ? 0
      : productivity !== null && quality !== null
        ? availability * productivity * quality
        : null
  return {
    ratios: { status: 'ok', oee, availability, productivity, quality },
    workCenterCount,
  }
}

type WorkCenterSummary = { workCenterId: string; summary: PassSummary }

// The summaries of the passes that computed, by work center, and the work centers left out because
// their own pass failed. A failed read the passes needed throws: the figure is then absent
// (excludedOf).
function summariesOf(
  requests: PassRequest[],
  outcomes: Map<PassRequest, PassOutcome>,
): { summaries: WorkCenterSummary[]; excluded: Exclusion[] } {
  const summaries: WorkCenterSummary[] = []
  const failed: Array<{ workCenterId: string; error: unknown; outage: boolean }> = []
  for (const request of requests) {
    const outcome = outcomes.get(request) as PassOutcome
    if (outcome.ok) {
      const summary = outcome.parts.summary as PassSummary
      summaries.push({ workCenterId: request.workCenterId, summary })
    } else failed.push({ workCenterId: request.workCenterId, ...outcome })
  }
  const { failure, excluded } = excludedOf(failed)
  if (failure) throw failure.error
  return { summaries, excluded }
}

// One entry per code over both shifts: a work center left out of both shows once
function mergeExcluded(into: Exclusion[], more: Exclusion[]) {
  for (const entry of more) {
    const known = into.find(e => e.code === entry.code)
    if (!known) {
      into.push({ ...entry, workCenterIds: [...entry.workCenterIds] })
      continue
    }
    for (const id of entry.workCenterIds) {
      if (!known.workCenterIds.includes(id)) known.workCenterIds.push(id)
    }
  }
}

// The current shift's passes load in its own lane, the previous shift's as history
const passesOf = (requests: PassRequest[], load: PassLoad) =>
  requests.length > 0 ? getPasses(requests, ['summary'], load) : Promise.resolve(new Map())

// What a part answers: its value, the work centers it left out, the work centers whose figures it
// names for another reason, and the cause of a failure inside it that left the value standing
type PartResult = {
  value: unknown
  excluded?: Exclusion[]
  named?: Array<{ code: string; workCenterIds: string[] }>
  failure?: unknown
}

/**
 * The plant's cards over every active physical work center, whatever the caller's own:
 * - oee: the current-shift passes of the work centers with a shift now (`full`, hourly, the keys
 *   monitoring/work-centers and GET /oee use) and the same work centers' previous-shift passes;
 * - states: deriveState over one batched stop read and one batched job read;
 * - shifts: the distinct current shifts.
 * Each part is isolated: a failed read makes it null with monitoring.section_unavailable and one
 * warn. Inside oee, failed previous passes make only `previous` null, with the same error. A work
 * center whose own pass failed, such as one whose tag cannot measure its mode, is left out of
 * `current` and `previous` (owner, 2026-11-29), with one { part: 'oee', code, workCenterIds } entry
 * per code; when it leaves out every work center with a shift now, oee is null. The work centers
 * whose current-shift productivity left out a job that cannot be calculated are named in one
 * { part: 'oee', code: 'monitoring.productivity_not_calculable', workCenterIds } entry (Ruling 59).
 */
export async function readPlant(): Promise<{
  answer: PlantAnswer
  workCenters: number | null
  serverTime: Date
}> {
  const now = new Date()
  const readIds = shared(() => workCenterClient.getActivePhysicalIds())
  const readShifts = shared(async () => getShifts(await readIds(), now))

  const parts: Record<Part, () => Promise<PartResult>> = {
    oee: async () => {
      const [ids, shifts] = await Promise.all([readIds(), readShifts()])
      const current: PassRequest[] = []
      const previous: PassRequest[] = []
      for (const id of ids) {
        const known = shifts[id]
        if (!known?.current) continue
        const c = resolveRange('currentShift', now, known) as MonitoringRange
        current.push({
          workCenterId: id,
          from: c.from,
          to: c.to,
          end: c.end,
          step: 'hour',
          variant: 'full',
        })
        const p = resolveRange('previousShift', now, known)
        if (p) {
          previous.push({
            workCenterId: id,
            from: p.from,
            to: p.to,
            end: p.end,
            step: null,
            variant: 'full',
          })
        }
      }

      const [currentOutcomes, previousOutcomes] = await Promise.all([
        passesOf(current, 'currentShift'),
        passesOf(previous, 'history'),
      ])
      const currentPasses = summariesOf(current, currentOutcomes)
      const excluded: Exclusion[] = []
      mergeExcluded(excluded, currentPasses.excluded)
      let previousRatios: PlantRatios | null = null
      let failure: unknown
      if (previous.length > 0) {
        try {
          const previousPasses = summariesOf(previous, previousOutcomes)
          mergeExcluded(excluded, previousPasses.excluded)
          // Every work center left out of it: no figure
          if (previousPasses.summaries.length > 0)
            previousRatios = composePlant(previousPasses.summaries.map(s => s.summary)).ratios
        } catch (error) {
          failure = error
        }
      }
      // Every work center with a shift now left out: no figure, only the entries naming them
      if (current.length > 0 && currentPasses.summaries.length === 0) {
        return { value: null, excluded, failure }
      }
      const { ratios, workCenterCount } = composePlant(currentPasses.summaries.map(s => s.summary))
      const value: PlantOee = {
        current: { ...ratios, asOf: floorToHalfMinute(now).toISOString() },
        previous: previousRatios,
        workCenterCount,
      }
      // The work centers whose current-shift productivity left out a job that cannot be
      // calculated, so someone sees which machines lack standards (Ruling 59)
      const notCalculable = currentPasses.summaries
        .filter(s => (s.summary.composition?.notCalculableJobs ?? 0) > 0)
        .map(s => s.workCenterId)
      const named =
        notCalculable.length > 0
          ? [{ code: NOT_CALCULABLE, workCenterIds: notCalculable }]
          : undefined
      return { value, excluded, named, failure }
    },
    // The stops decide first: only a work center with no open stop needs the job read (spec §4.5)
    states: async () => {
      const ids = await readIds()
      const jobRead = findWorkCenterJobs(ids)
      jobRead.catch(() => {})
      const stops = await findMonitoringStops(ids)
      let jobs: Record<string, WorkCenterJobs> | null = null
      let jobFailure: unknown
      try {
        jobs = await jobRead
      } catch (error) {
        jobFailure = error
      }
      const counts: StateCounts = {
        running: 0,
        unplanned_stop: 0,
        planned_stop: 0,
        idle: 0,
        total: ids.length,
        overrunPlannedStops: 0,
      }
      for (const id of ids) {
        const stop = stops[id]
        const job = jobs?.[id]
        const state = deriveState(
          {
            planned: stop?.planned ?? null,
            unplanned: stop?.unplanned ?? null,
            running: job?.running ?? null,
            jobReadFailed: jobs === null,
            lastStopEndedAt: stop?.lastStopEndedAt ?? null,
            lastJobEndedAt: job?.lastEndedAt ?? null,
          },
          now,
        )
        // Counts are complete or absent
        if (!state) throw jobFailure
        counts[state.value]++
        if (stop?.planned && stop.planned.plannedEndAt.getTime() < now.getTime()) {
          counts.overrunPlannedStops++
        }
      }
      return { value: counts }
    },
    shifts: async () => {
      const [ids, shifts] = await Promise.all([readIds(), readShifts()])
      return { value: groupShifts(ids, shifts) }
    },
  }

  const settled = await Promise.allSettled(PARTS.map(part => timeSection(part, parts[part])))

  const values: Partial<Record<Part, unknown>> = {}
  const errors: PlantAnswer['errors'] = []
  PARTS.forEach((part, i) => {
    const result = settled[i] as PromiseSettledResult<PartResult>
    if (result.status === 'fulfilled') {
      values[part] = result.value.value
      for (const { code, workCenterIds, cause } of result.value.excluded ?? []) {
        errors.push({ part, code, workCenterIds })
        logFailure(
          'Monitoring part left work centers out',
          { endpoint: 'plant', part, workCenterIds },
          cause,
        )
      }
      for (const { code, workCenterIds } of result.value.named ?? []) {
        errors.push({ part, code, workCenterIds })
      }
    }
    const failure = result.status === 'rejected' ? result.reason : result.value.failure
    if (result.status === 'fulfilled' && failure === undefined) return
    errors.push({ part, code: UNAVAILABLE })
    logFailure('Monitoring part failed', { endpoint: 'plant', part }, failure)
  })

  const ids = await readIds().catch(() => null)
  return {
    answer: {
      oee: (values.oee as PlantOee | undefined) ?? null,
      states: (values.states as StateCounts | undefined) ?? null,
      shifts: (values.shifts as MetaShift[] | undefined) ?? null,
      errors,
    },
    workCenters: ids?.length ?? null,
    serverTime: now,
  }
}
