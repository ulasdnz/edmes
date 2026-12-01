import { INTERNAL_TOKEN_HEADER } from '@mes/auth'
import { CustomError, getTraceId } from '@mes/core'
import { config } from '../../config/index.js'
import type { JobWindow } from '../../modules/oee/oee.types.js'
import { logger } from '../logger.js'
import { countDownstreamCall } from '../request-metrics.js'
import { slicer } from '../slices.js'
import { deadlineSignal } from './deadlines.js'

export interface ProductStandardTimeline {
  _id: string
  validFrom: string
  idealOutputPerMinute: number
  counterMultiplier: number | null
  idealSpeed: number | null
}

export interface TimelinesBatchItem {
  jobOrderId: string
  workCenterId: string
  productId: string
  from: Date
  to: Date
}

export interface QuantityAdjustmentRecord {
  _id: string
  jobOrderId?: string
  workCenterId?: string
  productId?: string
  amount: number
  time: string | Date
  reason?: string | null
}

export interface ScrapEntryRecord {
  _id: string
  jobOrderId?: string
  workCenterId?: string
  productId?: string
  amount: number
  reasonId: string | null
  startTime: string | Date
  endTime: string | Date
}

export interface JobOrderRecordsBatchResult {
  quantityAdjustmentsByJobOrderId: Record<string, QuantityAdjustmentRecord[]>
  scrapEntriesByJobOrderId: Record<string, ScrapEntryRecord[]>
}

async function request<T>(path: string, init?: RequestInit): Promise<T | null> {
  const done = countDownstreamCall('production')
  try {
    const res = await fetch(`${config.INTERNAL_API_PRODUCTION}${path}`, {
      ...init,
      signal: deadlineSignal('production', init?.signal),
      headers: {
        ...(init?.headers ?? {}),
        'x-trace-id': getTraceId() ?? '',
        [INTERNAL_TOKEN_HEADER]: config.INTERNAL_API_TOKEN,
        'content-type': 'application/json',
        accept: 'application/json',
      },
    })
    if (res.status === 404) return null
    // A failed answer is not an empty one; read as empty it would make the OEE wrong
    if (!res.ok) {
      logger.warn('Production internal fetch failed', {
        event: 'internal_api.production.fetch_failed',
        status: res.status,
        path,
      })
      throw new CustomError(503, 'error.production_unreachable')
    }
    const body = (await res.json()) as { data?: T }
    return body.data ?? null
  } catch (err) {
    if (err instanceof CustomError) throw err
    logger.warn('Production internal fetch errored', {
      event: 'internal_api.production.fetch_errored',
      path,
      error: err instanceof Error ? err.message : err,
    })
    throw new CustomError(503, 'error.production_unreachable')
  } finally {
    done()
  }
}

interface RawJobOrderWindow {
  _id: string
  workCenterId: string
  productId: string
  uom: string | null
  startTime: string
  endTime: string | null
}

// A job window with the symbol of its product's unit, null when production cannot find it
export type UnitJobWindow = JobWindow & { uom: string | null }

// Returns every started job order whose interval overlaps [from, to), oldest first. A running
// job order ends at `to`.
export async function findStartedJobOrders({
  workCenterId,
  from,
  to,
}: {
  workCenterId: string
  from: Date
  to: Date
}): Promise<JobWindow[]> {
  const params = new URLSearchParams({
    workCenterId,
    from: from.toISOString(),
    to: to.toISOString(),
  })
  const raw = await request<RawJobOrderWindow[]>(`/internal/v1/job-order-windows?${params}`)
  if (!raw) return []

  return raw.map(jo => ({
    jobOrderId: jo._id,
    workCenterId: jo.workCenterId,
    productId: jo.productId,
    start: new Date(jo.startTime),
    end: jo.endTime ? new Date(jo.endTime) : to,
  }))
}

interface TimelineResultItem {
  jobOrderId: string
  standards: ProductStandardTimeline[]
  qualityFlags: string[]
}

// The most items one call of the timelines and records routes accepts
const ITEMS_BATCH_LIMIT = 500
// The most work centers one call of the work-center-jobs and job-order-windows batch routes accepts
const WORK_CENTER_BATCH_LIMIT = 200

function chunked<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size))
  return chunks
}

// The body of each call, in slices of the event loop a call at a time: a long range's chunk sends
// hundreds of calls. They are all built before any is sent, so the calls still go out together.
async function bodiesOf<T>(items: T[], size: number, body: (chunk: T[]) => unknown) {
  const slice = slicer()
  const bodies: string[] = []
  for (const chunk of chunked(items, size)) {
    await slice()
    bodies.push(JSON.stringify(body(chunk)))
  }
  return bodies
}

// `request` answers null for a 404. These routes always answer 200 with an entry per item, so a 404
// means production has no such route: a failure, not an empty answer
const unreachable = () => new CustomError(503, 'error.production_unreachable')

export async function findProductStandardTimelinesBatch(
  items: TimelinesBatchItem[],
): Promise<Record<string, ProductStandardTimeline[]>> {
  if (items.length === 0) return {}

  const bodies = await bodiesOf(items, ITEMS_BATCH_LIMIT, chunk => ({
    items: chunk.map(i => ({
      jobOrderId: i.jobOrderId,
      workCenterId: i.workCenterId,
      productId: i.productId,
      from: i.from.toISOString(),
      to: i.to.toISOString(),
    })),
  }))
  const answers = await Promise.all(
    bodies.map(async body => {
      const answer = await request<{ items: TimelineResultItem[] }>(
        '/internal/v1/product-standards/timelines:batch',
        { method: 'POST', body },
      )
      if (answer === null) throw unreachable()
      return answer
    }),
  )

  const map: Record<string, ProductStandardTimeline[]> = {}
  for (const result of answers) {
    for (const entry of result.items) map[entry.jobOrderId] = entry.standards
  }
  return map
}

export async function findJobOrderRecordsBatch({
  items,
  include,
}: {
  items: Array<{ jobOrderId: string; from: Date; to: Date }>
  include: Array<'quantity_adjustments' | 'scrap_entries'>
}): Promise<JobOrderRecordsBatchResult> {
  const merged: JobOrderRecordsBatchResult = {
    quantityAdjustmentsByJobOrderId: {},
    scrapEntriesByJobOrderId: {},
  }
  if (items.length === 0) return merged

  const bodies = await bodiesOf(items, ITEMS_BATCH_LIMIT, chunk => ({
    items: chunk.map(i => ({
      jobOrderId: i.jobOrderId,
      from: i.from.toISOString(),
      to: i.to.toISOString(),
    })),
    include,
  }))
  const answers = await Promise.all(
    bodies.map(async body => {
      const answer = await request<JobOrderRecordsBatchResult>(
        '/internal/v1/job-order-records:batch',
        { method: 'POST', body },
      )
      if (answer === null) throw unreachable()
      return answer
    }),
  )

  for (const result of answers) {
    Object.assign(merged.quantityAdjustmentsByJobOrderId, result.quantityAdjustmentsByJobOrderId)
    Object.assign(merged.scrapEntriesByJobOrderId, result.scrapEntriesByJobOrderId)
  }
  return merged
}

export interface RunningJob {
  jobOrderId: string
  code: string
  productId: string
  productCode: string | null
  productName: string | null
  uom: string | null
  targetQuantity: number
  plannedStartAt: Date | null
  dueAt: Date | null
  startTime: Date
}

export interface WorkCenterJobs {
  running: RunningJob | null
  lastEndedAt: Date | null
}

interface RawWorkCenterJobs {
  running:
    | (Omit<RunningJob, 'plannedStartAt' | 'dueAt' | 'startTime'> & {
        plannedStartAt: string | null
        dueAt: string | null
        startTime: string
      })
    | null
  lastEndedAt: string | null
}

const toDateOrNull = (value: string | null) => (value ? new Date(value) : null)

/**
 * The running job order and the last end of many work centers. Ids beyond 200 go in further calls
 * sent in parallel; the answers merge into one record keyed by work center id. One failed call
 * fails the whole one.
 */
export async function findWorkCenterJobs(ids: string[]): Promise<Record<string, WorkCenterJobs>> {
  const answers = await Promise.all(
    chunked(ids, WORK_CENTER_BATCH_LIMIT).map(async chunk => {
      const answer = await request<Record<string, RawWorkCenterJobs>>(
        '/internal/v1/work-center-jobs:batch',
        { method: 'POST', body: JSON.stringify({ workCenterIds: chunk }) },
      )
      if (answer === null) throw unreachable()
      return answer
    }),
  )

  const merged: Record<string, WorkCenterJobs> = {}
  for (const answer of answers) {
    for (const [id, jobs] of Object.entries(answer)) {
      merged[id] = {
        running: jobs.running && {
          ...jobs.running,
          plannedStartAt: toDateOrNull(jobs.running.plannedStartAt),
          dueAt: toDateOrNull(jobs.running.dueAt),
          startTime: new Date(jobs.running.startTime),
        },
        lastEndedAt: toDateOrNull(jobs.lastEndedAt),
      }
    }
  }
  return merged
}

/**
 * The job order windows of many work centers, each with its own range and with its product's unit.
 * Items beyond 200 go in further calls sent in parallel; the answers merge into one record keyed by
 * work center id. A running job order ends at the `to` of its own item. One failed call fails the
 * whole one.
 */
export async function findJobWindowsBatch(
  items: Array<{ workCenterId: string; from: Date; to: Date }>,
): Promise<Record<string, UnitJobWindow[]>> {
  const answers = await Promise.all(
    chunked(items, WORK_CENTER_BATCH_LIMIT).map(async chunk => {
      const answer = await request<Record<string, RawJobOrderWindow[]>>(
        '/internal/v1/job-order-windows:batch',
        {
          method: 'POST',
          body: JSON.stringify({
            items: chunk.map(i => ({
              workCenterId: i.workCenterId,
              from: i.from.toISOString(),
              to: i.to.toISOString(),
            })),
          }),
        },
      )
      if (answer === null) throw unreachable()
      return answer
    }),
  )

  const endOf = new Map(items.map(i => [i.workCenterId, i.to]))
  const merged: Record<string, UnitJobWindow[]> = {}
  for (const answer of answers) {
    for (const [workCenterId, windows] of Object.entries(answer)) {
      const rangeEnd = endOf.get(workCenterId)
      merged[workCenterId] = windows.map(jo => ({
        jobOrderId: jo._id,
        workCenterId: jo.workCenterId,
        productId: jo.productId,
        uom: jo.uom,
        start: new Date(jo.startTime),
        end: jo.endTime ? new Date(jo.endTime) : (rangeEnd as Date),
      }))
    }
  }
  return merged
}
