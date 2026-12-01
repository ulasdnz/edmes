import express, { type RequestHandler, type Router } from 'express'
import { Types } from 'mongoose'
import request from 'supertest'
import { type MockInstance, vi } from 'vitest'
import { errorHandler } from '../../core/middleware/error-handler.js'
import {
  counterOf,
  type Floor,
  occurrence,
  oid,
  type RawJob,
  stubFloor,
} from '../oee/_test-floor.js'
import { PlannedStop } from '../planned-stop/planned-stop.model.js'
import { Reason } from '../reason/reason.model.js'
import { UnplannedStop } from '../unplanned-stop/unplanned-stop.model.js'

// The plant floor of the monitoring/plant and monitoring/production tests: work-center, production
// and telemetry answer from the in-memory floor, the stops live in the real MongoDB. The plant is in
// Istanbul (UTC+3); 06:00 local is 03:00Z.

// A plant-local time on 2026-11-23 (a Monday), or on the given day: 'HH:MM' or 'HH:MM:SS'
export const local = (time: string, day = '2026-11-23') =>
  new Date(`${day}T${time.length === 5 ? `${time}:00` : time}.000+03:00`)
export const iso = (d: Date) => d.toISOString()
export const now = (at: Date) => vi.setSystemTime(at)

export type Occurrence = ReturnType<typeof occurrence>

export const MORNING_ID = oid()
export const DAY_ID = oid()
export const NIGHT_ID = oid()
export const MORNING = occurrence(local('06:00'), local('14:00'), 'Morning', MORNING_ID)
export const DAY = occurrence(local('07:00'), local('19:00'), 'Day', DAY_ID)
export const NIGHT = occurrence(local('22:00', '2026-11-22'), local('06:00'), 'Night', NIGHT_ID)

let floor: Floor
let seq = 0
const actor = new Types.ObjectId()

export function startFloor(): Floor {
  floor = stubFloor()
  seq = 0
  return floor
}

export type Setup = {
  // The current shift; Morning when not given, none when null
  current?: Occurrence | null
  previous?: Occurrence | null
  occurrences?: Occurrence[]
  // Counts a minute of its counter; the ideal rate when not given
  counts?: number
  snapshot?: Record<string, unknown>
}

// A count-based physical work center with its counter bound, and no job order yet
export function workCenter(setup: Setup = {}): string {
  const id = oid()
  const code = `WC-${String(++seq).padStart(3, '0')}`
  floor.workCenters.set(id, {
    snapshot: {
      _id: id,
      code,
      name: `Line ${code}`,
      type: 'physical',
      productivityMode: 'count_based',
      status: 'active',
      tagBindings: { productionCounterTagId: counterOf(id) },
      ...setup.snapshot,
    },
    jobs: [],
    shifts: {
      current: setup.current === undefined ? MORNING : setup.current,
      previous: setup.previous ?? null,
    },
    occurrences: setup.occurrences ?? [],
    running: null,
    lastEndedAt: null,
  })
  if (setup.counts !== undefined) floor.countsPerMinute.set(counterOf(id), setup.counts)
  return id
}

export const virtualWorkCenter = (): string => {
  const id = oid()
  floor.workCenters.set(id, {
    snapshot: { _id: id, code: `V-${++seq}`, name: 'Line', type: 'virtual', status: 'active' },
    jobs: [],
    shifts: { current: MORNING, previous: null },
  })
  return id
}

export type JobOptions = {
  uom?: string
  // The standard's parts a minute in place of the ideal 30
  ideal?: number
}

// A job order on the work center; one without an end is its running job order
export function job(
  workCenterId: string,
  start: Date,
  end: Date | null,
  options: JobOptions = {},
): string {
  const wc = floor.workCenters.get(workCenterId)
  if (!wc) throw new Error(`no work center ${workCenterId}`)
  const raw: RawJob = {
    _id: oid(),
    workCenterId,
    productId: oid(),
    uom: options.uom ?? 'pcs',
    startTime: iso(start),
    endTime: end ? iso(end) : null,
  }
  wc.jobs.push(raw)
  if (options.ideal !== undefined) {
    floor.standards.set(raw._id, [
      { validFrom: '2025-01-01T00:00:00.000Z', idealOutputPerMinute: options.ideal },
    ])
  }
  if (end === null) {
    wc.running = {
      jobOrderId: raw._id,
      code: `JO-${++seq}`,
      productId: raw.productId,
      productCode: 'P-1002',
      productName: 'Cap 38 mm blue',
      uom: raw.uom,
      targetQuantity: 20000,
      plannedStartAt: null,
      dueAt: null,
      startTime: raw.startTime,
    }
  } else if (!wc.lastEndedAt || Date.parse(wc.lastEndedAt) < end.getTime()) {
    wc.lastEndedAt = iso(end)
  }
  return raw._id
}

export function scrap(jobOrderId: string, amount: number, from: Date, to: Date, reasonId?: string) {
  const records = floor.records.get(jobOrderId) ?? { scrap: [], adjustments: [] }
  records.scrap.push({
    jobOrderId,
    amount,
    reasonId: reasonId ?? null,
    startTime: iso(from),
    endTime: iso(to),
  })
  floor.records.set(jobOrderId, records)
}

export const reason = (name: string, extra: Record<string, unknown> = {}) =>
  Reason.create({
    code: `R-${++seq}`,
    name,
    usages: ['unplanned_stop', 'planned_stop', 'scrap'],
    createdBy: actor,
    ...extra,
  })

export const unplannedStop = (workCenterId: string, startAt: Date, endAt: Date | null) =>
  UnplannedStop.create({
    workCenterId: new Types.ObjectId(workCenterId),
    reasonId: null,
    source: 'run_mode',
    startAt,
    endAt,
    createdBy: null,
  })

// A planned stop that started at `startAt`: active while `endAt` is null, closed once it is set
export const plannedStop = (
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

// A planned stop on record for later, not started yet
export const upcomingPlannedStop = (
  workCenterId: string,
  reasonId: Types.ObjectId,
  plannedStartAt: Date,
  plannedEndAt: Date,
) =>
  PlannedStop.create({
    workCenterId: new Types.ObjectId(workCenterId),
    reasonId,
    plannedOwnerId: actor,
    source: 'scheduled',
    startMode: 'automatic',
    status: 'planned',
    plannedStartAt,
    plannedEndAt,
    actualStartAt: null,
    actualEndAt: null,
  })

// ── The caller and the request ──────────────────────────────────────────────

export type Caller = {
  id: string
  roles: string[]
  permissions: string[]
  workCenterIds?: string[]
}

// A caller with only readPlantMetrics and no work center of their own
export const caller = (over: Partial<Caller> = {}): Caller => ({
  id: oid(),
  roles: [],
  permissions: ['readPlantMetrics'],
  workCenterIds: [],
  ...over,
})

export function appFor(user: Caller, i18n: RequestHandler, routes: Router[]) {
  const app = express()
  app.use(i18n)
  app.use((req, _res, next) => {
    req.user = user
    next()
  })
  for (const router of routes) app.use(router)
  app.use(errorHandler)
  return app
}

export const getFrom = (
  app: ReturnType<typeof appFor>,
  path: string,
  query: Record<string, string> = {},
) => {
  const qs = new URLSearchParams(query).toString()
  return request(app).get(`${path}${qs ? `?${qs}` : ''}`)
}

export const callsTo = (path: string) => floor.calls.filter(c => c.path === path)

export const logged = (spy: MockInstance, event: string) =>
  spy.mock.calls
    .map(c => c[1] as Record<string, unknown> | undefined)
    .filter(fields => fields?.event === event)
