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

export type FloorWorkCenter = {
  snapshot: Record<string, unknown>
  jobs: RawJob[]
  shifts?: { current: RawOccurrence | null; previous: RawOccurrence | null }
}

type SummaryWire = { from: string; to: string }
type SummaryItemWire = { tagId: string; produced?: SummaryWire[]; speed?: SummaryWire[] }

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
  // While set, every answer waits for it
  gate: Promise<void> | null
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

export const occurrence = (startedAt: Date, endsAt: Date, name = 'Morning'): RawOccurrence => ({
  shiftId: 'ffffffffffffffffffffffff',
  name,
  startedAt: startedAt.toISOString(),
  endsAt: endsAt.toISOString(),
})

const minutesOf = (w: SummaryWire) => (Date.parse(w.to) - Date.parse(w.from)) / MIN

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
    case '/internal/v1/job-order-windows:batch':
      return Object.fromEntries(
        (body.items as Array<{ workCenterId: string; from: string; to: string }>).map(i => [
          i.workCenterId,
          (floor.workCenters.get(i.workCenterId)?.jobs ?? []).filter(j =>
            overlaps(j, i.from, i.to),
          ),
        ]),
      )
    case '/internal/v1/work-center-jobs:batch':
      return Object.fromEntries(
        (body.workCenterIds as string[]).map(id => [id, { running: null, lastEndedAt: null }]),
      )
    case '/internal/v1/product-standards/timelines:batch':
      return {
        items: (body.items as Array<{ jobOrderId: string }>).map(i => ({
          jobOrderId: i.jobOrderId,
          standards: [
            {
              _id: 'std',
              validFrom: '2025-01-01T00:00:00.000Z',
              idealOutputPerMinute: IDEAL_PER_MINUTE,
              counterMultiplier: 1,
              idealSpeed: null,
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
        (body.items as SummaryItemWire[]).map(item => {
          const rate = floor.countsPerMinute.get(item.tagId) ?? IDEAL_PER_MINUTE
          const windows = (item.produced ?? []).map(w => ({
            from: w.from,
            to: w.to,
            value: rate * minutesOf(w),
            qualityFlags: [],
          }))
          return [
            item.tagId,
            { produced: { windows, total: windows.reduce((s, w) => s + w.value, 0) } },
          ]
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
    gate: null,
  }
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
    floor.calls.push({ path, body })
    if (floor.gate) await floor.gate
    const status = floor.failing.get(path)
    if (status) return { ok: false, status, json: async () => ({ error: { code: 'down' } }) }
    const data = answer(floor, path, body)
    if (data === null) return { ok: false, status: 404, json: async () => ({}) }
    return { ok: true, status: 200, json: async () => ({ data }) }
  })
  return floor
}
