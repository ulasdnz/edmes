import { getTraceId } from '@mes/core'
import { publishEvent } from '@mes/events'
import { logger } from '../lib/logger.js'
import { streamClient } from '../lib/redis.js'

const STREAM = 'events.performance'

export async function emit(type: string, data: Record<string, unknown>): Promise<void> {
  try {
    await publishEvent(streamClient, STREAM, type, { ...data, traceId: getTraceId() })
  } catch (err) {
    logger.warn(`Failed to publish event ${type}`, {
      event: 'events.publish.failed',
      eventType: type,
      error: err instanceof Error ? err.message : err,
    })
  }
}

export const emitReasonCreated = (reasonId: string) => emit('reason.created', { reasonId })
export const emitReasonUpdated = (reasonId: string) => emit('reason.updated', { reasonId })
export const emitReasonDeleted = (reasonId: string) => emit('reason.deleted', { reasonId })

export const emitPolicyUpdated = (workCenterId: string | null) =>
  emit('policy.updated', { workCenterId })

/**
 * A stop's write can change figures from the earliest start the stop had, before or after the write,
 * to now: before it, the stop did not exist; after its end, if it has one, the stop was already
 * counted as running until then. Kept figures overlapping this are dropped (CLAUDE.md routing-key
 * rule: the writer knows the old and new values).
 */
const affectedFrom = (from: Date) => ({ affected: { from: from.toISOString(), to: null } })

export const emitPlannedStopCreated = (plannedStopId: string, workCenterId: string, from: Date) =>
  emit('planned_stop.created', { plannedStopId, workCenterId, ...affectedFrom(from) })
export const emitPlannedStopUpdated = (plannedStopId: string, workCenterId: string, from: Date) =>
  emit('planned_stop.updated', { plannedStopId, workCenterId, ...affectedFrom(from) })
export const emitPlannedStopStarted = (plannedStopId: string, workCenterId: string, from: Date) =>
  emit('planned_stop.started', { plannedStopId, workCenterId, ...affectedFrom(from) })
export const emitPlannedStopClosed = (plannedStopId: string, workCenterId: string, from: Date) =>
  emit('planned_stop.closed', { plannedStopId, workCenterId, ...affectedFrom(from) })
export const emitPlannedStopCancelled = (plannedStopId: string, workCenterId: string, from: Date) =>
  emit('planned_stop.cancelled', { plannedStopId, workCenterId, ...affectedFrom(from) })
export const emitPlannedStopDeleted = (plannedStopId: string, workCenterId: string, from: Date) =>
  emit('planned_stop.deleted', { plannedStopId, workCenterId, ...affectedFrom(from) })

export const emitPlannedStopTemplateCreated = (templateId: string, workCenterIds: string[]) =>
  emit('planned_stop_template.created', { templateId, workCenterIds })
export const emitPlannedStopTemplateUpdated = (templateId: string, workCenterIds: string[]) =>
  emit('planned_stop_template.updated', { templateId, workCenterIds })
export const emitPlannedStopTemplateDeleted = (templateId: string, workCenterIds: string[]) =>
  emit('planned_stop_template.deleted', { templateId, workCenterIds })
export const emitPlannedStopTemplateStarted = (
  templateId: string,
  workCenterIds: string[],
  plannedStopId: string,
) => emit('planned_stop_template.started', { templateId, workCenterIds, plannedStopId })

export const emitPlannedStopScheduleCreated = (scheduleId: string, workCenterIds: string[]) =>
  emit('planned_stop_schedule.created', { scheduleId, workCenterIds })
export const emitPlannedStopScheduleUpdated = (scheduleId: string, workCenterIds: string[]) =>
  emit('planned_stop_schedule.updated', { scheduleId, workCenterIds })
export const emitPlannedStopScheduleDeleted = (scheduleId: string, workCenterIds: string[]) =>
  emit('planned_stop_schedule.deleted', { scheduleId, workCenterIds })

// An unplanned stop's start never changes once it is recorded: its writes affect from it on
export const emitUnplannedStopOpened = (
  unplannedStopId: string,
  workCenterId: string,
  from: Date,
) => emit('unplanned_stop.opened', { unplannedStopId, workCenterId, ...affectedFrom(from) })
export const emitUnplannedStopUpdated = (
  unplannedStopId: string,
  workCenterId: string,
  from: Date,
) => emit('unplanned_stop.updated', { unplannedStopId, workCenterId, ...affectedFrom(from) })
export const emitUnplannedStopClosed = (
  unplannedStopId: string,
  workCenterId: string,
  from: Date,
) => emit('unplanned_stop.closed', { unplannedStopId, workCenterId, ...affectedFrom(from) })
// Converting records a planned stop over the unplanned one, without a planned_stop event of its own
export const emitUnplannedStopConverted = (
  unplannedStopId: string,
  workCenterId: string,
  from: Date,
  convertedToPlannedStopId?: string,
) =>
  emit('unplanned_stop.converted', {
    unplannedStopId,
    workCenterId,
    ...(convertedToPlannedStopId ? { convertedToPlannedStopId } : {}),
    ...affectedFrom(from),
  })
