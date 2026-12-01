import { CustomError } from '@mes/core'
import { type PaginatedResult, paginate } from '@mes/core/pagination'
import { Types } from 'mongoose'
import {
  emitPlannedStopCancelled,
  emitPlannedStopClosed,
  emitPlannedStopCreated,
  emitPlannedStopDeleted,
  emitPlannedStopStarted,
  emitPlannedStopUpdated,
} from '../../jobs/events.js'
import { getById as getWorkCenter } from '../../lib/internal-api/work-center.client.js'
import { logger } from '../../lib/logger.js'
import { Reason } from '../reason/reason.model.js'
import {
  checkRunModeAfterPlannedStop,
  leaveAfterPlannedCheck,
  plannedStopCovering,
  runModeTagIdFromCursor,
} from '../run-mode/run-mode.processor.js'
import { closeIfOpen as closeOpenUnplanned } from '../unplanned-stop/unplanned-stop.service.js'
import { type IPlannedStop, PlannedStop } from './planned-stop.model.js'

export interface CreatePlannedStopInput {
  workCenterId: string
  reasonId: string
  plannedOwnerId: string
  plannedStartAt: Date
  plannedEndAt: Date
  actualStartAt?: Date
  actualEndAt?: Date
  status?: 'planned' | 'closed'
  startMode?: 'automatic' | 'manual'
  source?: 'manual' | 'converted' | 'template' | 'scheduled'
  templateId?: string
  scheduleId?: string
  description?: string
  props?: Record<string, unknown>
}

export interface UpdatePlannedStopInput {
  reasonId?: string
  plannedOwnerId?: string
  plannedStartAt?: Date
  plannedEndAt?: Date
  description?: string | null
  props?: Record<string, unknown>
}

export interface ClosePlannedStopInput {
  actualEndAt?: Date
  description?: string
}

export interface PlannedStopListInput {
  page?: number
  limit?: number
  sort?: string
  workCenterId?: string
  accessibleWorkCenterIds?: string[]
  status?: 'planned' | 'active' | 'closed' | 'cancelled'
  reasonId?: string
  from?: Date
  to?: Date
}

function isDuplicateKeyError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: number }).code === 11000
}

async function assertNoOverlap(
  workCenterId: Types.ObjectId,
  plannedStartAt: Date,
  plannedEndAt: Date,
  excludeId?: Types.ObjectId,
): Promise<void> {
  const filter: Record<string, unknown> = {
    workCenterId,
    status: { $ne: 'cancelled' },
    plannedStartAt: { $lt: plannedEndAt },
    plannedEndAt: { $gt: plannedStartAt },
  }
  if (excludeId) filter._id = { $ne: excludeId }
  const clash = await PlannedStop.exists(filter)
  if (clash) throw new CustomError(409, 'error.planned_stop_overlap')
}

async function assertReasonAllows(
  reasonId: Types.ObjectId,
  field: 'canStartManually' | 'canBeScheduled' | 'canConvertFromUnplanned',
): Promise<void> {
  const reason = await Reason.findById(reasonId)
    .select({ [field]: 1, isActive: 1, usages: 1 })
    .lean()
  if (!reason) throw new CustomError(404, 'error.reason_not_found')
  if (!reason.isActive) throw new CustomError(400, 'error.reason_inactive')
  if (!reason[field]) throw new CustomError(400, `error.reason_${field}_denied`)
  if (!reason.usages?.includes('planned_stop')) {
    throw new CustomError(400, 'error.reason_usage_mismatch')
  }
}

// The earliest start a planned stop had, before or after a write, planned or actual: its events say
// what the write can change from there on (jobs/events.ts)
export function earliestStart(
  ...stops: Array<Pick<IPlannedStop, 'plannedStartAt' | 'actualStartAt'>>
): Date {
  const starts = stops.flatMap(s => [s.plannedStartAt, s.actualStartAt ?? s.plannedStartAt])
  return new Date(Math.min(...starts.map(d => d.getTime())))
}

export async function create(data: CreatePlannedStopInput, userId: string): Promise<IPlannedStop> {
  if (data.plannedEndAt <= data.plannedStartAt) {
    throw new CustomError(400, 'error.planned_stop_invalid_window')
  }
  const wcObjectId = new Types.ObjectId(data.workCenterId)
  const reasonObjectId = new Types.ObjectId(data.reasonId)
  await assertReasonAllows(reasonObjectId, 'canStartManually')

  await assertNoOverlap(wcObjectId, data.plannedStartAt, data.plannedEndAt)

  const status = data.status ?? 'planned'
  if (status === 'closed') {
    if (!data.actualStartAt || !data.actualEndAt) {
      throw new CustomError(400, 'error.planned_stop_closed_requires_actuals')
    }
    if (data.actualEndAt <= data.actualStartAt) {
      throw new CustomError(400, 'error.planned_stop_invalid_actual_window')
    }
  }

  try {
    const doc = await PlannedStop.create({
      workCenterId: wcObjectId,
      reasonId: reasonObjectId,
      plannedOwnerId: new Types.ObjectId(data.plannedOwnerId),
      source: data.source ?? 'manual',
      startMode: data.startMode ?? 'manual',
      status,
      plannedStartAt: data.plannedStartAt,
      plannedEndAt: data.plannedEndAt,
      actualStartAt: data.actualStartAt ?? null,
      actualEndAt: data.actualEndAt ?? null,
      templateId: data.templateId ? new Types.ObjectId(data.templateId) : null,
      scheduleId: data.scheduleId ? new Types.ObjectId(data.scheduleId) : null,
      description: data.description ?? null,
      props: data.props,
      createdBy: new Types.ObjectId(userId),
    })
    emitPlannedStopCreated(doc._id.toString(), data.workCenterId, earliestStart(doc))
    return doc
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      throw new CustomError(409, 'error.planned_stop_active_exists')
    }
    throw err
  }
}

export async function getById(id: string): Promise<IPlannedStop> {
  const doc = await PlannedStop.findById(id).lean().select('-__v')
  if (!doc) throw new CustomError(404, 'error.not_found')
  return doc as IPlannedStop
}

export async function list(input: PlannedStopListInput): Promise<PaginatedResult<IPlannedStop>> {
  const { page = 1, limit = 20, sort, from, to, ...filters } = input

  const query: Record<string, unknown> = {}
  if (filters.workCenterId) {
    query.workCenterId = new Types.ObjectId(filters.workCenterId)
  } else if (filters.accessibleWorkCenterIds) {
    query.workCenterId = { $in: filters.accessibleWorkCenterIds.map(id => new Types.ObjectId(id)) }
  }
  if (filters.reasonId) query.reasonId = new Types.ObjectId(filters.reasonId)
  if (filters.status) query.status = filters.status

  if (from || to) {
    const range: Record<string, Date> = {}
    if (from) range.$gte = from
    if (to) range.$lte = to
    query.plannedStartAt = range
  }

  return paginate(
    PlannedStop,
    query,
    { page, limit, sort },
    // Only an order an index serves; any other sorts the whole history in memory
    { allowedSortFields: ['createdAt'] },
  )
}

export async function update(
  id: string,
  data: UpdatePlannedStopInput,
  userId: string,
): Promise<IPlannedStop> {
  const existing = await PlannedStop.findById(id).lean()
  if (!existing) throw new CustomError(404, 'error.not_found')

  const $set: Record<string, unknown> = { updatedBy: new Types.ObjectId(userId) }

  if (data.reasonId !== undefined) {
    const reasonObjectId = new Types.ObjectId(data.reasonId)
    await assertReasonAllows(reasonObjectId, 'canStartManually')
    $set.reasonId = reasonObjectId
  }
  if (data.plannedOwnerId !== undefined) {
    $set.plannedOwnerId = new Types.ObjectId(data.plannedOwnerId)
  }
  if (data.description !== undefined) $set.description = data.description
  if (data.props !== undefined) $set.props = data.props

  const windowTouched = data.plannedStartAt !== undefined || data.plannedEndAt !== undefined
  if (windowTouched) {
    if (existing.status !== 'planned') {
      throw new CustomError(400, 'error.planned_stop_window_locked')
    }
    const nextStart = data.plannedStartAt ?? existing.plannedStartAt
    const nextEnd = data.plannedEndAt ?? existing.plannedEndAt
    if (nextEnd <= nextStart) {
      throw new CustomError(400, 'error.planned_stop_invalid_window')
    }
    await assertNoOverlap(existing.workCenterId, nextStart, nextEnd, existing._id)
    $set.plannedStartAt = nextStart
    $set.plannedEndAt = nextEnd
  }

  const doc = await PlannedStop.findOneAndUpdate(
    { _id: id },
    { $set },
    { returnDocument: 'after', runValidators: true },
  )
  if (!doc) throw new CustomError(404, 'error.not_found')
  emitPlannedStopUpdated(
    doc._id.toString(),
    doc.workCenterId.toString(),
    earliestStart(existing, doc),
  )
  return doc
}

export async function start(
  id: string,
  userId: string,
  options: { actualStartAt?: Date } = {},
): Promise<IPlannedStop> {
  const existing = await PlannedStop.findById(id)
  if (!existing) throw new CustomError(404, 'error.not_found')
  if (existing.status === 'cancelled') {
    throw new CustomError(400, 'error.planned_stop_cancelled')
  }
  if (existing.status === 'active') return existing
  if (existing.status === 'closed') {
    throw new CustomError(400, 'error.planned_stop_already_closed')
  }

  const workCenterId = existing.workCenterId
  const actualStartAt = options.actualStartAt ?? new Date()

  await closeOpenUnplanned(workCenterId.toString(), actualStartAt, { closedBy: userId })

  try {
    const updated = await PlannedStop.findOneAndUpdate(
      { _id: id, status: 'planned' },
      {
        $set: {
          status: 'active',
          actualStartAt,
          actualEndAt: null,
          operatorId: new Types.ObjectId(userId),
          updatedBy: new Types.ObjectId(userId),
        },
      },
      { returnDocument: 'after', runValidators: true },
    )
    if (!updated) throw new CustomError(409, 'error.planned_stop_state_conflict')
    emitPlannedStopStarted(
      updated._id.toString(),
      workCenterId.toString(),
      earliestStart(existing, updated),
    )
    return updated
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      throw new CustomError(409, 'error.planned_stop_active_exists')
    }
    throw err
  }
}

export async function close(
  id: string,
  data: ClosePlannedStopInput,
  userId: string,
): Promise<IPlannedStop> {
  const existing = await PlannedStop.findById(id).lean()
  if (!existing) throw new CustomError(404, 'error.not_found')
  if (existing.status !== 'active') {
    throw new CustomError(400, 'error.planned_stop_not_active')
  }

  const actualEndAt = data.actualEndAt ?? new Date()
  if (existing.actualStartAt && actualEndAt <= existing.actualStartAt) {
    throw new CustomError(400, 'error.planned_stop_invalid_actual_window')
  }

  const $set: Record<string, unknown> = {
    status: 'closed',
    actualEndAt,
    closedBy: new Types.ObjectId(userId),
    updatedBy: new Types.ObjectId(userId),
  }
  if (data.description !== undefined) $set.description = data.description

  const doc = await PlannedStop.findOneAndUpdate(
    { _id: id, status: 'active' },
    { $set },
    { returnDocument: 'after', runValidators: true },
  )
  if (!doc) throw new CustomError(409, 'error.planned_stop_state_conflict')

  await maybeOpenUnplannedAfterClose(doc, actualEndAt)

  emitPlannedStopClosed(
    doc._id.toString(),
    doc.workCenterId.toString(),
    earliestStart(existing, doc),
  )
  return doc
}

// Rule 4 of the run-mode stops: a machine that still stands when the planned stop ends gets its stop
// at the end. When the run mode cannot be read, the check after the planned stop decides it once
// telemetry answers
async function maybeOpenUnplannedAfterClose(
  closed: IPlannedStop,
  actualEndAt: Date,
): Promise<void> {
  const workCenterId = closed.workCenterId.toString()
  const logFields = {
    plannedStopId: closed._id.toString(),
    workCenterId,
    actualEndAt: actualEndAt.toISOString(),
  }

  // The planned stop is closed already; nothing here may fail the close
  try {
    // Another planned stop covers E, as the check after a planned stop finds it: one that is planned
    // or active, or one that closed after E, such as a converted one. This one ended at E and covers
    // it no longer
    if (await plannedStopCovering(workCenterId, actualEndAt)) return

    // undefined when work-center cannot answer; its client logs why
    const workCenter = await getWorkCenter(workCenterId).catch(() => undefined)
    if (workCenter !== undefined) {
      const runModeTagId = workCenter?.tagBindings?.runModeTagId
      if (runModeTagId) {
        await checkRunModeAfterPlannedStop({ workCenterId, runModeTagId }, actualEndAt)
      }
      return
    }

    // Without work-center, the tag of the run-mode signals processed for the work center stands in
    const runModeTagId = await runModeTagIdFromCursor(workCenterId)
    if (runModeTagId) {
      await leaveAfterPlannedCheck({ workCenterId, runModeTagId }, actualEndAt)
      return
    }
    logger.warn('Run mode after a planned stop not checked: no run-mode tag known', {
      event: 'planned_stop.run_mode_unmonitored',
      ...logFields,
    })
  } catch (err) {
    logger.error('Run mode after a planned stop could not be checked; a stop may be lost', {
      event: 'planned_stop.run_mode_check_failed',
      ...logFields,
      error: err instanceof Error ? err.message : err,
    })
  }
}

export async function cancel(id: string, userId: string): Promise<IPlannedStop> {
  const existing = await PlannedStop.findById(id).lean()
  if (!existing) throw new CustomError(404, 'error.not_found')
  if (existing.status !== 'planned') {
    throw new CustomError(400, 'error.planned_stop_not_cancellable')
  }

  const doc = await PlannedStop.findOneAndUpdate(
    { _id: id, status: 'planned' },
    {
      $set: {
        status: 'cancelled',
        updatedBy: new Types.ObjectId(userId),
      },
    },
    { returnDocument: 'after', runValidators: true },
  )
  if (!doc) throw new CustomError(409, 'error.planned_stop_state_conflict')
  emitPlannedStopCancelled(
    doc._id.toString(),
    doc.workCenterId.toString(),
    earliestStart(existing, doc),
  )
  return doc
}

export async function remove(id: string): Promise<IPlannedStop> {
  const existing = await PlannedStop.findById(id).lean()
  if (!existing) throw new CustomError(404, 'error.not_found')
  if (existing.status === 'active') {
    throw new CustomError(400, 'error.planned_stop_active_cannot_delete')
  }

  const doc = await PlannedStop.findOneAndDelete({ _id: id })
  if (!doc) throw new CustomError(404, 'error.not_found')
  emitPlannedStopDeleted(doc._id.toString(), doc.workCenterId.toString(), earliestStart(doc))
  return doc
}
