import { type AuthUser, hasPermission } from '@mes/auth'
import { CustomError } from '@mes/core'
import { SYSTEM_IDENTITY } from '../../constants/identity.js'
import { getActiveOperators } from '../../lib/internal-api/operators.client.js'
import {
  findWorkCenterJobs,
  type RunningJob,
  type WorkCenterJobs,
} from '../../lib/internal-api/production.client.js'
import {
  getShifts,
  type ShiftOccurrence,
  type WorkCenterShifts,
} from '../../lib/internal-api/shift.client.js'
import { type SummaryItem, summariesBatch } from '../../lib/internal-api/telemetry.client.js'
import { getUserNames } from '../../lib/internal-api/user.client.js'
import type { WorkCenterSnapshot } from '../../lib/internal-api/work-center.client.js'
import * as workCenterClient from '../../lib/internal-api/work-center.client.js'
import { timeSection } from '../../lib/request-metrics.js'
import type { PassRequest, PassResult, PassStep, PassSummary } from '../oee/oee.compute.js'
import { getPasses, type PassLoad, type PassOutcome, type PassPart } from '../oee/pass.cache.js'
import { logFailure, passErrorCode } from './failure-log.js'
import { type MonitoringRange, resolveRange } from './range.js'
import { deriveState } from './state.js'
import { findMonitoringStops, type MonitoringStops } from './stops.repository.js'
import { SECTIONS, type Section } from './work-centers.validators.js'

const UNAVAILABLE = 'monitoring.section_unavailable'
const NO_CONTEXT = 'monitoring.no_context'
const FORBIDDEN = 'auth.insufficient_permissions'

// Spec §3.1: a section is answered only when the caller holds every permission it needs
const NEEDS: Record<Section, string[]> = {
  state: ['readUnplannedStops', 'readPlannedStops'],
  stops: ['readUnplannedStops', 'readPlannedStops'],
  shift: ['readSchedules'],
  job: ['readJobOrders'],
  production: ['readJobOrders', 'readProductionAdjustments'],
  operators: ['readOperators'],
  oee: ['readOee'],
  oeePrevious: ['readOee'],
  timeline: ['readJobOrders', 'readUnplannedStops', 'readPlannedStops'],
  signal: ['readEdgeDevices'],
}

export type Pace = 'on_pace' | 'behind' | 'not_started' | null

export interface SectionError {
  section: Section
  code: string
}

export interface MetaShift {
  shiftId: string
  name: string
  startedAt: string
  endsAt: string
  workCenterCount: number
}

export type WorkCenterRow = {
  workCenterId: string
  code: string | null
  name: string | null
  errors: SectionError[]
} & Partial<Record<Section, unknown>>

export interface WorkCentersAnswer {
  data: WorkCenterRow[]
  // `shifts` only for a caller with readSchedules; null when the shifts could not be read
  meta: { serverTime: string; shifts?: MetaShift[] | null }
}

// What a section answers for one work center: a value (null when there is nothing to show), or an
// error code. A failure carries its cause, logged once per section.
type Cell = { value: unknown } | { error: string; failure?: { cause: unknown } }

const isoOrNull = (d: Date | null) => d?.toISOString() ?? null

/**
 * The pace mark of the running job order, from its production since it started to `asOf`, the end
 * of what the pass measured (spec §3.1): rate = jobProduced ÷ (asOf − startTime), finish = asOf +
 * (targetQuantity − jobProduced) ÷ rate, on pace when finish ≤ dueAt. Compared cross-multiplied, so
 * a finish exactly at dueAt is on pace. A job order that started at or after asOf is not the one
 * the pass measured, so it has no mark.
 */
export function paceOf(
  jobProduced: number | null,
  job: Pick<RunningJob, 'startTime' | 'targetQuantity' | 'dueAt'> | null,
  asOf: Date,
): Pace {
  if (jobProduced === null || job === null) return null
  const elapsedMs = asOf.getTime() - job.startTime.getTime()
  if (elapsedMs <= 0) return null
  if (jobProduced <= 0) return 'not_started'
  if (!job.dueAt) return null
  const remaining = job.targetQuantity - jobProduced
  return remaining * elapsedMs <= (job.dueAt.getTime() - asOf.getTime()) * jobProduced
    ? 'on_pace'
    : 'behind'
}

const shiftView = (s: ShiftOccurrence) => ({
  shiftId: s.shiftId,
  name: s.name,
  startedAt: s.startedAt.toISOString(),
  endsAt: s.endsAt.toISOString(),
})

const jobView = (job: RunningJob) => ({
  jobOrderId: job.jobOrderId,
  code: job.code,
  productId: job.productId,
  productCode: job.productCode,
  productName: job.productName,
  uom: job.uom,
  targetQuantity: job.targetQuantity,
  plannedStartAt: isoOrNull(job.plannedStartAt),
  dueAt: isoOrNull(job.dueAt),
  startTime: job.startTime.toISOString(),
})

const stopsView = (stops: MonitoringStops | undefined) => ({
  unplanned: stops?.unplanned
    ? { ...stops.unplanned, startAt: stops.unplanned.startAt.toISOString() }
    : null,
  planned: stops?.planned
    ? {
        ...stops.planned,
        startedAt: stops.planned.startedAt.toISOString(),
        plannedEndAt: stops.planned.plannedEndAt.toISOString(),
      }
    : null,
})

const productionView = (summary: PassSummary, running: RunningJob | null) => {
  const p = summary.production
  return {
    produced: p.produced,
    good: p.good,
    scrap: p.scrap,
    adjustments: p.adjustments,
    expected: p.plan,
    plannedSeconds: p.plannedSeconds,
    jobProduced: p.jobProduced,
    pace: paceOf(p.jobProduced, running, new Date(summary.to)),
    speed: p.speed,
    asOf: summary.to,
  }
}

const ratiosOf = (summary: PassSummary) =>
  summary.oee && {
    status: summary.oee.status,
    oee: summary.oee.oee,
    availability: summary.oee.availability,
    productivity: summary.oee.productivity,
    quality: summary.oee.quality,
  }

// The tags bound to a physical work center
const boundTags = (snapshot: WorkCenterSnapshot): string[] => {
  const t = snapshot.tagBindings
  return [t?.runModeTagId, t?.speedTagId, t?.productionCounterTagId].filter(
    (id): id is string => typeof id === 'string' && id.length > 0,
  )
}

// Receiving only when the edge devices of all the bound tags are online (Decision 12)
const signalOf = (tags: string[], items: Record<string, SummaryItem | null>) => {
  if (tags.length === 0) return null
  return tags.every(tag => items[tag]?.device?.status === 'online') ? 'receiving' : 'not_receiving'
}

// A read several sections share, started by the first that needs it. The empty handler keeps a
// failure that no section awaits yet from being an unhandled rejection; each section still gets it.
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

// Every visible id asked, once each and in the order asked; without ids, every one the caller sees
async function scopeOf(user: AuthUser, asked: string[] | undefined): Promise<string[]> {
  const all = user.id === SYSTEM_IDENTITY
  if (asked === undefined) {
    return all ? workCenterClient.getActivePhysicalIds() : [...new Set(user.workCenterIds ?? [])]
  }
  const unique = [...new Set(asked)]
  if (all) return unique
  const visible = new Set(user.workCenterIds ?? [])
  return unique.filter(id => visible.has(id))
}

export function groupShifts(ids: string[], shifts: Record<string, WorkCenterShifts>): MetaShift[] {
  const groups = new Map<string, MetaShift>()
  for (const id of ids) {
    const current = shifts[id]?.current
    if (!current) continue
    const key = `${current.shiftId}:${current.startedAt.toISOString()}`
    const group = groups.get(key) ?? { ...shiftView(current), workCenterCount: 0 }
    group.workCenterCount++
    groups.set(key, group)
  }
  return [...groups.values()].sort(
    (a, b) => a.startedAt.localeCompare(b.startedAt) || a.shiftId.localeCompare(b.shiftId),
  )
}

/**
 * The asked sections of many work centers, each over its current shift:
 * 1. the scope: the visible ids asked, or every one the caller sees;
 * 2. the snapshots once, which leave out virtual, archived and unknown work centers;
 * 3. the sections the caller may see, together under timeSection. The reads they share run once:
 *    the shifts, the stops, the jobs, and one getPasses call for the current shift (`full`, hourly
 *    buckets, the key GET /oee and the series use) and one for the previous (`full`, no buckets,
 *    `summary` only);
 * 4. a section whose read failed is null with monitoring.section_unavailable on every row, and a
 *    pass that failed makes only its work center's period sections null, with
 *    error.tag_kind_mismatch when its tag cannot measure its mode; each failed section logs one warn.
 */
export async function readWorkCenters(input: {
  user: AuthUser
  workCenterIds?: string[]
  include: Section[]
}): Promise<WorkCentersAnswer> {
  const { user } = input
  const now = new Date()
  const include = SECTIONS.filter(s => input.include.includes(s))
  const permitted = include.filter(s => NEEDS[s].every(code => hasPermission(user, code)))
  const seesShifts = hasPermission(user, 'readSchedules')

  const scope = await scopeOf(user, input.workCenterIds)
  const snapshots = scope.length > 0 ? await workCenterClient.getWorkCentersByIds(scope) : {}
  const ids = scope.filter(id => {
    const snapshot = snapshots[id]
    return (
      snapshot !== null &&
      snapshot !== undefined &&
      snapshot.type !== 'virtual' &&
      snapshot.status !== 'archived'
    )
  })
  const meta: WorkCentersAnswer['meta'] = { serverTime: now.toISOString() }
  if (ids.length === 0) {
    if (seesShifts) meta.shifts = []
    return { data: [], meta }
  }

  const currentParts: PassPart[] = []
  if (permitted.includes('oee') || permitted.includes('production')) currentParts.push('summary')
  if (permitted.includes('timeline')) currentParts.push('timeline')

  const readShifts = shared(() => getShifts(ids, now))

  // Each work center's `full` pass over one of its shifts, by work center; none without that shift.
  // The current shift's passes load in its own lane, the previous shift's as history.
  const passesOver = async (
    pick: (shifts: WorkCenterShifts) => MonitoringRange | null,
    step: PassStep,
    parts: PassPart[],
    load: PassLoad,
  ): Promise<Map<string, PassOutcome>> => {
    const shifts = await readShifts()
    const requests = new Map<string, PassRequest>()
    for (const workCenterId of ids) {
      const range = shifts[workCenterId] ? pick(shifts[workCenterId]) : null
      if (!range) continue
      const { from, to, end } = range
      requests.set(workCenterId, { workCenterId, from, to, end, step, variant: 'full' })
    }
    if (requests.size === 0) return new Map()
    const outcomes = await getPasses([...requests.values()], parts, load)
    return new Map([...requests].map(([id, r]) => [id, outcomes.get(r) as PassOutcome]))
  }

  const reads = {
    shifts: readShifts,
    stops: shared(() => findMonitoringStops(ids)),
    jobs: shared(() => findWorkCenterJobs(ids)),
    operators: shared(async () => {
      const active = await getActiveOperators(ids)
      const operatorIds = [...new Set(Object.values(active).flatMap(l => l.map(o => o.operatorId)))]
      const names = operatorIds.length > 0 ? await getUserNames(operatorIds) : {}
      return { active, names }
    }),
    devices: shared(async () => {
      const tags = [...new Set(ids.flatMap(id => boundTags(snapshots[id] as WorkCenterSnapshot)))]
      if (tags.length === 0) return {}
      return summariesBatch(tags.map(tagId => ({ tagId, device: true as const })))
    }),
    // The keys GET /oee with range=currentShift or previousShift, and the series, use
    current: shared(() =>
      passesOver(
        shifts => resolveRange('currentShift', now, shifts),
        'hour',
        currentParts,
        'currentShift',
      ),
    ),
    previous: shared(() =>
      passesOver(
        shifts => (shifts.current ? resolveRange('previousShift', now, shifts) : null),
        null,
        ['summary'],
        'history',
      ),
    ),
  }

  // A period section of one work center: no current shift is no context, a failed pass unavailable,
  // or the mismatch of its tag so that whoever reads it sees the binding is wrong
  const periodCell = (
    passes: Map<string, PassOutcome>,
    id: string,
    view: (parts: Partial<PassResult>) => unknown,
  ): Cell => {
    const outcome = passes.get(id)
    if (!outcome) return { error: NO_CONTEXT }
    if (!outcome.ok) {
      return { error: passErrorCode(outcome.error), failure: { cause: outcome.error } }
    }
    return { value: view(outcome.parts) }
  }

  const sections: Record<Section, () => Promise<(id: string) => Cell>> = {
    // The stops decide first: only a work center with no open stop needs the job read (spec §4.5)
    state: async () => {
      const jobRead = reads.jobs()
      const stops = await reads.stops()
      let jobs: Record<string, WorkCenterJobs> | null = null
      let jobFailure: unknown
      try {
        jobs = await jobRead
      } catch (error) {
        jobFailure = error
      }
      return id => {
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
        return state ? { value: state } : { error: UNAVAILABLE, failure: { cause: jobFailure } }
      }
    },
    shift: async () => {
      const shifts = await reads.shifts()
      return id => {
        const current = shifts[id]?.current
        return current ? { value: shiftView(current) } : { error: NO_CONTEXT }
      }
    },
    job: async () => {
      const jobs = await reads.jobs()
      return id => {
        const running = jobs[id]?.running
        return { value: running ? jobView(running) : null }
      }
    },
    production: async () => {
      const [passes, jobs] = await Promise.all([reads.current(), reads.jobs()])
      return id =>
        periodCell(passes, id, ({ summary }) =>
          productionView(summary as PassSummary, jobs[id]?.running ?? null),
        )
    },
    stops: async () => {
      const stops = await reads.stops()
      return id => ({ value: stopsView(stops[id]) })
    },
    operators: async () => {
      const { active, names } = await reads.operators()
      return id => ({
        value: (active[id] ?? []).map(o => ({
          operatorId: o.operatorId,
          name: names[o.operatorId] ?? null,
          checkedInAt: o.checkedInAt.toISOString(),
        })),
      })
    },
    oee: async () => {
      const passes = await reads.current()
      return id =>
        periodCell(passes, id, ({ summary }) => {
          const ratios = ratiosOf(summary as PassSummary)
          return ratios && { ...ratios, asOf: (summary as PassSummary).to }
        })
    },
    // No previous shift is nothing to show; it is compared only with a current shift
    oeePrevious: async () => {
      const [shifts, passes] = await Promise.all([reads.shifts(), reads.previous()])
      return id => {
        const known = shifts[id]
        if (!known?.current) return { error: NO_CONTEXT }
        if (!known.previous) return { value: null }
        return periodCell(passes, id, ({ summary }) => {
          const s = summary as PassSummary
          const ratios = ratiosOf(s)
          return ratios && { ...ratios, from: s.from, to: s.to }
        })
      }
    },
    timeline: async () => {
      const passes = await reads.current()
      return id => periodCell(passes, id, ({ timeline }) => timeline ?? null)
    },
    signal: async () => {
      const items = await reads.devices()
      return id => ({ value: signalOf(boundTags(snapshots[id] as WorkCenterSnapshot), items) })
    },
  }

  const metaShifts = seesShifts
    ? reads
        .shifts()
        .then(shifts => groupShifts(ids, shifts))
        .catch(error => {
          logFailure('Monitoring section failed', { section: 'meta.shifts' }, error)
          return null
        })
    : undefined
  const settled = await Promise.allSettled(
    permitted.map(section => timeSection(section, () => sections[section]())),
  )

  const cellsOf = new Map<Section, (id: string) => Cell>()
  permitted.forEach((section, i) => {
    const result = settled[i] as PromiseSettledResult<(id: string) => Cell>
    if (result.status === 'fulfilled') {
      cellsOf.set(section, result.value)
      return
    }
    logFailure('Monitoring section failed', { section }, result.reason)
    cellsOf.set(section, () => ({ error: UNAVAILABLE }))
  })

  // By section, the known failures apart from the programming errors, so neither hides the other
  const failed = new Map<string, { section: Section; workCenterIds: string[]; cause: unknown }>()
  const data = ids.map(id => {
    const snapshot = snapshots[id] as WorkCenterSnapshot
    // The keys in the order of spec §3.1: the work center, the sections, then the errors
    const row: Record<string, unknown> = {
      workCenterId: id,
      code: snapshot.code ?? null,
      name: snapshot.name ?? null,
    }
    const errors: SectionError[] = []
    for (const section of include) {
      const cell = cellsOf.get(section)?.(id) ?? { error: FORBIDDEN }
      if ('value' in cell) {
        row[section] = cell.value
        continue
      }
      row[section] = null
      errors.push({ section, code: cell.error })
      if (cell.failure) {
        const { cause } = cell.failure
        const key = `${section}:${cause instanceof CustomError}`
        const known = failed.get(key) ?? { section, workCenterIds: [], cause }
        known.workCenterIds.push(id)
        failed.set(key, known)
      }
    }
    row.errors = errors
    return row as WorkCenterRow
  })

  for (const { section, workCenterIds, cause } of failed.values()) {
    logFailure('Monitoring section failed', { section, workCenterIds }, cause)
  }

  if (metaShifts) meta.shifts = await metaShifts
  return { data, meta }
}
