import { Types } from 'mongoose'
import { vi } from 'vitest'

// The other services, stubbed at HTTP for the pass and series tests: work-center, production and
// telemetry answer from an in-memory floor, as their batch routes do

export type RawJob = {
  _id: string
  workCenterId: string
  productId: string
  uom: string | null
  startTime: string
  endTime: string | null
}

type RawOccurrence = { shiftId: string; name: string; startedAt: string; endsAt: string }

// The running job order as production's work-center-jobs batch answers it
export type RawRunning = {
  jobOrderId: string
  code: string
  productId: string
  productCode: string | null
  productName: string | null
  uom: string | null
  targetQuantity: number
  plannedStartAt: string | null
  dueAt: string | null
  startTime: string
}

export type FloorWorkCenter = {
  snapshot: Record<string, unknown>
  jobs: RawJob[]
  shifts?: { current: RawOccurrence | null; previous: RawOccurrence | null }
  // Every shift occurrence of its calendars, in time order; none when not set
  occurrences?: RawOccurrence[]
  // What the work-center-jobs batch answers; none running and no last end when not set
  running?: RawRunning | null
  lastEndedAt?: string | null
  // The open check-ins, newest first
  operators?: Array<{ operatorId: string; checkedInAt: string }>
}

type SummaryWire = { from: string; to: string }
type SummaryItemWire = {
  tagId: string
  produced?: SummaryWire[]
  speed?: SummaryWire[]
  latest?: true
  device?: true
}

export const MIN = 60_000
// Every job's standard: this many parts a minute, one part per count
export const IDEAL_PER_MINUTE = 30

export interface Floor {
  workCenters: Map<string, FloorWorkCenter>
  calls: Array<{ path: string; body: Record<string, unknown> }>
  // Counts a minute of each counter tag; a tag not listed counts IDEAL_PER_MINUTE
  countsPerMinute: Map<string, number>
  // Paths answered with this HTTP status instead of their data
  failing: Map<string, number>
  // Paths that accept the request and never answer: only the request's own signal ends it, as with
  // a real fetch
  hanging: Set<string>
  // While set, every answer waits for it
  gate: Promise<void> | null
  // The scrap entries and quantity adjustments of each job order; none when not listed
  records: Map<string, { scrap: unknown[]; adjustments: unknown[] }>
  // The latest value of each speed tag, and the steady speed of its windows
  speeds: Map<string, { value: number; occurredAt: string; unit?: string | null }>
  // The edge device status of each tag; a tag not listed has no device
  devices: Map<string, 'online' | 'offline' | 'unknown'>
  // Tags answered with this item error instead of their summaries
  tagErrors: Map<string, string>
  // The users user-service knows; any other id is unknown
  users: Map<string, { name: string; surname: string }>
  // The standards of a job order in place of the steady IDEAL_PER_MINUTE one
  standards: Map<string, Array<{ validFrom: string; idealOutputPerMinute: number }>>
}

export const oid = () => new Types.ObjectId().toHexString()

export const counterOf = (workCenterId: string) => `counter-${workCenterId}`

export const countBased = (id: string) => ({
  _id: id,
  type: 'physical',
  productivityMode: 'count_based',
  status: 'active',
  tagBindings: { productionCounterTagId: counterOf(id) },
})

export const rawJob = (workCenterId: string, startTime: Date, endTime: Date | null): RawJob => ({
  _id: oid(),
  workCenterId,
  productId: oid(),
  uom: 'pcs',
  startTime: startTime.toISOString(),
  endTime: endTime?.toISOString() ?? null,
})

export const occurrence = (
  startedAt: Date,
  endsAt: Date,
  name = 'Morning',
  shiftId = 'ffffffffffffffffffffffff',
): RawOccurrence => ({
  shiftId,
  name,
  startedAt: startedAt.toISOString(),
  endsAt: endsAt.toISOString(),
})

const minutesOf = (w: SummaryWire) => (Date.parse(w.to) - Date.parse(w.from)) / MIN

// An answer the route refuses with 400, as its validator does
const REFUSED = Symbol('refused')

const overlaps = (job: RawJob, from: string, to: string) =>
  Date.parse(job.startTime) < Date.parse(to) &&
  (job.endTime === null || Date.parse(job.endTime) > Date.parse(from))

function answer(floor: Floor, path: string, body: Record<string, unknown>): unknown {
  const single = path.match(/^\/internal\/v1\/work-centers\/([0-9a-f]{24})$/)
  if (single) return floor.workCenters.get(single[1] as string)?.snapshot ?? null
  switch (path) {
    case '/internal/v1/work-centers:batch':
      return Object.fromEntries(
        (body.ids as string[]).map(id => [id, floor.workCenters.get(id)?.snapshot ?? null]),
      )
    case '/internal/v1/work-centers/shifts:batch':
      return Object.fromEntries(
        (body.workCenterIds as string[]).map(id => [
          id,
          floor.workCenters.get(id)?.shifts ?? { current: null, previous: null },
        ]),
      )
    case '/internal/v1/work-centers/shift-occurrences:batch': {
      const from = Date.parse(body.from as string)
      const to = Date.parse(body.to as string)
      // Work-center's validator refuses a range whose `to` is not after its `from`
      if (to <= from) return REFUSED
      return Object.fromEntries(
        (body.workCenterIds as string[]).map(id => [
          id,
          (floor.workCenters.get(id)?.occurrences ?? []).filter(
            o => Date.parse(o.endsAt) > from && Date.parse(o.startedAt) < to,
          ),
        ]),
      )
    }
    case '/internal/v1/job-order-windows:batch': {
      const items = body.items as Array<{ workCenterId: string; from: string; to: string }>
      // Production's validator refuses an item whose `to` is not after its `from`
      if (items.some(i => Date.parse(i.to) <= Date.parse(i.from))) return REFUSED
      return Object.fromEntries(
        items.map(i => [
          i.workCenterId,
          (floor.workCenters.get(i.workCenterId)?.jobs ?? []).filter(j =>
            overlaps(j, i.from, i.to),
          ),
        ]),
      )
    }
    case '/internal/v1/work-centers/active-physical':
      return [...floor.workCenters]
        .filter(([, wc]) => wc.snapshot.type === 'physical' && wc.snapshot.status === 'active')
        .map(([id]) => id)
    case '/internal/v1/operators/active:batch':
      return Object.fromEntries(
        (body.workCenterIds as string[]).map(id => [
          id,
          floor.workCenters.get(id)?.operators ?? [],
        ]),
      )
    case '/internal/v1/users/names:batch':
      return Object.fromEntries((body.ids as string[]).map(id => [id, floor.users.get(id) ?? null]))
    case '/internal/v1/work-center-jobs:batch':
      return Object.fromEntries(
        (body.workCenterIds as string[]).map(id => {
          const wc = floor.workCenters.get(id)
          return [id, { running: wc?.running ?? null, lastEndedAt: wc?.lastEndedAt ?? null }]
        }),
      )
    case '/internal/v1/product-standards/timelines:batch':
      return {
        items: (body.items as Array<{ jobOrderId: string }>).map(i => ({
          jobOrderId: i.jobOrderId,
          standards: (
            floor.standards.get(i.jobOrderId) ?? [
              { validFrom: '2025-01-01T00:00:00.000Z', idealOutputPerMinute: IDEAL_PER_MINUTE },
            ]
          ).map((s, n) => ({ _id: `std-${n}`, counterMultiplier: 1, idealSpeed: null, ...s })),
          qualityFlags: [],
        })),
      }
    case '/internal/v1/job-order-records:batch': {
      const ids = (body.items as Array<{ jobOrderId: string }>).map(i => i.jobOrderId)
      return {
        quantityAdjustmentsByJobOrderId: Object.fromEntries(
          ids.map(id => [id, floor.records.get(id)?.adjustments ?? []]),
        ),
        scrapEntriesByJobOrderId: Object.fromEntries(
          ids.map(id => [id, floor.records.get(id)?.scrap ?? []]),
        ),
      }
    }
    case '/internal/v1/historian/summaries:batch':
      return Object.fromEntries(
        (body.items as SummaryItemWire[]).map(item => {
          const code = floor.tagErrors.get(item.tagId)
          if (code) return [item.tagId, { error: { code } }]
          const rate = floor.countsPerMinute.get(item.tagId) ?? IDEAL_PER_MINUTE
          const windows = (item.produced ?? []).map(w => ({
            from: w.from,
            to: w.to,
            value: rate * minutesOf(w),
            qualityFlags: [],
          }))
          const answer: Record<string, unknown> = {
            produced: { windows, total: windows.reduce((s, w) => s + w.value, 0) },
          }
          const speed = floor.speeds.get(item.tagId)?.value ?? 0
          if (item.speed) {
            const speedWindows = item.speed.map(w => ({
              from: w.from,
              to: w.to,
              durationMs: minutesOf(w) * MIN,
              timeWeightedAverage: speed,
              valueArea: speed * minutesOf(w) * MIN,
              sampleCount: 1,
            }))
            answer.speed = {
              windows: speedWindows,
              total: { durationMs: 0, timeWeightedAverage: 0, valueArea: 0 },
            }
          }
          if (item.latest) answer.latest = floor.speeds.get(item.tagId) ?? null
          if (item.device) {
            const status = floor.devices.get(item.tagId)
            answer.device = status ? { status } : null
          }
          return [item.tagId, answer]
        }),
      )
    default:
      throw new Error(`no stub for ${path}`)
  }
}

/** A fresh floor whose answers replace the global fetch until vi.unstubAllGlobals. */
export function stubFloor(): Floor {
  const floor: Floor = {
    workCenters: new Map(),
    calls: [],
    countsPerMinute: new Map(),
    failing: new Map(),
    hanging: new Set(),
    gate: null,
    records: new Map(),
    speeds: new Map(),
    devices: new Map(),
    tagErrors: new Map(),
    users: new Map(),
    standards: new Map(),
  }
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
    floor.calls.push({ path, body })
    if (floor.hanging.has(path)) {
      const signal = init?.signal
      return new Promise((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }
    if (floor.gate) await floor.gate
    const status = floor.failing.get(path)
    if (status) return { ok: false, status, json: async () => ({ error: { code: 'down' } }) }
    const data = answer(floor, path, body)
    if (data === REFUSED) {
      return { ok: false, status: 400, json: async () => ({ error: { code: 'validation' } }) }
    }
    if (data === null) return { ok: false, status: 404, json: async () => ({}) }
    return { ok: true, status: 200, json: async () => ({ data }) }
  })
  return floor
}
