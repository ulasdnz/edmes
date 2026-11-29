import {
  findWorkCenterJobs,
  type WorkCenterJobs,
} from '../../lib/internal-api/production.client.js'
import { getShifts } from '../../lib/internal-api/shift.client.js'
import * as workCenterClient from '../../lib/internal-api/work-center.client.js'
import { logger } from '../../lib/logger.js'
import { timeSection } from '../../lib/request-metrics.js'
import type { PassRequest, PassSummary } from '../oee/oee.compute.js'
import { getPasses, type PassOutcome } from '../oee/pass.cache.js'
import { floorToHalfMinute, type MonitoringRange, resolveRange } from './range.js'
import { deriveState, type StateValue } from './state.js'
import { findMonitoringStops } from './stops.repository.js'
import { groupShifts, type MetaShift } from './work-centers.service.js'

const UNAVAILABLE = 'monitoring.section_unavailable'

export const PARTS = ['oee', 'states', 'shifts'] as const

export type Part = (typeof PARTS)[number]

export interface PlantRatios {
  status: 'ok' | 'no_context'
  oee: number
  availability: number
  productivity: number
  quality: number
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
  errors: Array<{ part: Part; code: string }>
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error))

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
 *   policy forbids over 100%, a job that ran without output entering with ratio 0;
 * - quality = Σ (quality × net run) ÷ Σ net run, net run being the same Σ (ratio × run), so that
 *   OEE = A × P × Q = good output time ÷ planned time.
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
      ratios: { status: 'no_context', oee: 0, availability: 0, productivity: 0, quality: 0 },
      workCenterCount,
    }
  }
  const availability = runMs / plannedMs
  const productivity = jobRunMs > 0 ? netRunMs / jobRunMs : 0
  const quality = netRunMs > 0 ? goodRunMs / netRunMs : 0
  return {
    ratios: {
      status: 'ok',
      oee: availability * productivity * quality,
      availability,
      productivity,
      quality,
    },
    workCenterCount,
  }
}

// The summaries of every pass, or the first failure: plant figures are complete or absent
function summariesOf(outcomes: Map<PassRequest, PassOutcome>): PassSummary[] {
  return [...outcomes.values()].map(outcome => {
    if (!outcome.ok) throw outcome.error
    return outcome.parts.summary as PassSummary
  })
}

const passesOf = (requests: PassRequest[]) =>
  requests.length > 0 ? getPasses(requests, ['summary']) : Promise.resolve(new Map())

// What a part answers: its value, and the cause of a failure inside it that left the value standing
type PartResult = { value: unknown; failure?: unknown }

/**
 * The plant's cards over every active physical work center, whatever the caller's own:
 * - oee: the current-shift passes of the work centers with a shift now (`full`, hourly, the keys
 *   monitoring/work-centers and GET /oee use) and the same work centers' previous-shift passes;
 * - states: deriveState over one batched stop read and one batched job read;
 * - shifts: the distinct current shifts.
 * Each part is isolated: a failed read makes it null with monitoring.section_unavailable and one
 * warn. Inside oee, failed previous passes make only `previous` null, with the same error.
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
        passesOf(current),
        passesOf(previous),
      ])
      const { ratios, workCenterCount } = composePlant(summariesOf(currentOutcomes))
      let previousRatios: PlantRatios | null = null
      let failure: unknown
      if (previous.length > 0) {
        try {
          previousRatios = composePlant(summariesOf(previousOutcomes)).ratios
        } catch (error) {
          failure = error
        }
      }
      const value: PlantOee = {
        current: { ...ratios, asOf: floorToHalfMinute(now).toISOString() },
        previous: previousRatios,
        workCenterCount,
      }
      return failure === undefined ? { value } : { value, failure }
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
    if (result.status === 'fulfilled') values[part] = result.value.value
    const failure = result.status === 'rejected' ? result.reason : result.value.failure
    if (result.status === 'fulfilled' && failure === undefined) return
    errors.push({ part, code: UNAVAILABLE })
    logger.warn('Monitoring part failed', {
      event: 'monitoring.section_failed',
      endpoint: 'plant',
      part,
      error: errorMessage(failure),
    })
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
