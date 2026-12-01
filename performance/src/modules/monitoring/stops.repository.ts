import { type PipelineStage, Types } from 'mongoose'
import { cacheWrap } from '../../lib/cache.js'
import { PlannedStop, type PlannedStopSource } from '../planned-stop/planned-stop.model.js'
import { Reason } from '../reason/reason.model.js'
import { UnplannedStop, type UnplannedStopSource } from '../unplanned-stop/unplanned-stop.model.js'
import { REASON_NAMES_KEY, REASON_NAMES_TTL_SECONDS } from './reason-names.cache.js'

export interface OpenUnplanned {
  unplannedStopId: string
  reasonId: string | null
  reasonName: string | null
  source: UnplannedStopSource
  startAt: Date
}

export interface ActivePlanned {
  plannedStopId: string
  reasonId: string
  reasonName: string | null
  source: PlannedStopSource
  startedAt: Date
  plannedEndAt: Date
}

export interface MonitoringStops {
  unplanned: OpenUnplanned | null
  planned: ActivePlanned | null
  lastStopEndedAt: Date | null
}

type OpenUnplannedDoc = {
  _id: Types.ObjectId
  workCenterId: Types.ObjectId
  reasonId: Types.ObjectId | null
  source: UnplannedStopSource
  startAt: Date
}

type ActivePlannedDoc = {
  _id: Types.ObjectId
  workCenterId: Types.ObjectId
  reasonId: Types.ObjectId
  source: PlannedStopSource
  actualStartAt: Date | null
  plannedStartAt: Date
  plannedEndAt: Date
}

// The latest end of each work center is the first key of its group: a DISTINCT_SCAN reads one key
// per work center, however many ended stops it has. The partial indexes hold ended stops only, so
// planned stops on record for the future never come first.
export const lastUnplannedEndPipeline = (ids: Types.ObjectId[]): PipelineStage[] => [
  { $match: { workCenterId: { $in: ids }, endAt: { $type: 'date' } } },
  { $sort: { workCenterId: 1, endAt: -1 } },
  { $group: { _id: '$workCenterId', lastEndedAt: { $first: '$endAt' } } },
]

export const lastPlannedEndPipeline = (ids: Types.ObjectId[]): PipelineStage[] => [
  { $match: { workCenterId: { $in: ids }, actualEndAt: { $type: 'date' } } },
  { $sort: { workCenterId: 1, actualEndAt: -1 } },
  { $group: { _id: '$workCenterId', lastEndedAt: { $first: '$actualEndAt' } } },
]

// Reasons are few and renamed rarely: one map, dropped by every reason write in this service
async function getReasonNames(): Promise<Record<string, string>> {
  return cacheWrap<Record<string, string>>(REASON_NAMES_KEY, REASON_NAMES_TTL_SECONDS, async () => {
    const reasons = await Reason.find()
      .select({ _id: 1, name: 1 })
      .lean<Array<{ _id: Types.ObjectId; name: string }>>()
    return Object.fromEntries(reasons.map(r => [r._id.toString(), r.name]))
  })
}

// The open unplanned stop, the active planned stop and the latest end of either kind of every work
// center, in four queries however many ids. A work center has at most one of each open stop
// (unique partial indexes).
export async function findMonitoringStops(
  workCenterIds: string[],
): Promise<Record<string, MonitoringStops>> {
  const unique = [...new Set(workCenterIds)]
  if (unique.length === 0) return {}
  const ids = unique.map(id => new Types.ObjectId(id))

  const [unplannedDocs, plannedDocs, unplannedEnds, plannedEnds, reasonNames] = await Promise.all([
    UnplannedStop.find({ workCenterId: { $in: ids }, endAt: null })
      .select('_id workCenterId reasonId source startAt')
      .lean<OpenUnplannedDoc[]>(),
    PlannedStop.find({ workCenterId: { $in: ids }, status: 'active' })
      .select('_id workCenterId reasonId source actualStartAt plannedStartAt plannedEndAt')
      .lean<ActivePlannedDoc[]>(),
    UnplannedStop.aggregate<{ _id: Types.ObjectId; lastEndedAt: Date }>(
      lastUnplannedEndPipeline(ids),
    ),
    PlannedStop.aggregate<{ _id: Types.ObjectId; lastEndedAt: Date }>(lastPlannedEndPipeline(ids)),
    getReasonNames(),
  ])

  const unplannedByWc = new Map(unplannedDocs.map(d => [d.workCenterId.toString(), d]))
  const plannedByWc = new Map(plannedDocs.map(d => [d.workCenterId.toString(), d]))
  const endByWc = new Map<string, Date>()
  for (const { _id, lastEndedAt } of [...unplannedEnds, ...plannedEnds]) {
    const known = endByWc.get(_id.toString())
    if (!known || known.getTime() < lastEndedAt.getTime()) endByWc.set(_id.toString(), lastEndedAt)
  }

  const result: Record<string, MonitoringStops> = {}
  for (const id of unique) {
    const unplanned = unplannedByWc.get(id)
    const planned = plannedByWc.get(id)
    result[id] = {
      unplanned: unplanned
        ? {
            unplannedStopId: unplanned._id.toString(),
            reasonId: unplanned.reasonId?.toString() ?? null,
            reasonName: (unplanned.reasonId && reasonNames[unplanned.reasonId.toString()]) || null,
            source: unplanned.source,
            startAt: unplanned.startAt,
          }
        : null,
      planned: planned
        ? {
            plannedStopId: planned._id.toString(),
            reasonId: planned.reasonId.toString(),
            reasonName: reasonNames[planned.reasonId.toString()] ?? null,
            source: planned.source,
            startedAt: planned.actualStartAt ?? planned.plannedStartAt,
            plannedEndAt: planned.plannedEndAt,
          }
        : null,
      lastStopEndedAt: endByWc.get(id) ?? null,
    }
  }
  return result
}
