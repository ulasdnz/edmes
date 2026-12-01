import { Types } from 'mongoose'
import { clip } from '../../utils/intervals.js'
import { PlannedStop } from '../planned-stop/planned-stop.model.js'
import * as reasonService from '../reason/reason.service.js'
import { UnplannedStop } from '../unplanned-stop/unplanned-stop.model.js'
import type { StopInterval } from './oee.types.js'

export type FindStopsInput = {
  workCenterId: string
  from: Date
  to: Date
  // Applied to the unplanned query only — micro-stops are conceptually unplanned.
  excludeUnplannedSystemReasonCodes?: string[]
}

export type FindStopsResult = {
  planned: StopInterval[]
  unplanned: StopInterval[]
  microStopReasonId: string
}

type PlannedProjection = {
  _id: Types.ObjectId
  workCenterId: Types.ObjectId
  reasonId: Types.ObjectId
  status: string
  plannedStartAt: Date
  plannedEndAt: Date
  actualStartAt: Date | null
  actualEndAt: Date | null
}

type UnplannedProjection = {
  _id: Types.ObjectId
  workCenterId: Types.ObjectId
  reasonId: Types.ObjectId | null
  startAt: Date
  endAt: Date | null
  convertedToPlannedStopId: Types.ObjectId | null
}

const PLANNED_PROJECTION = {
  _id: 1,
  workCenterId: 1,
  reasonId: 1,
  status: 1,
  plannedStartAt: 1,
  plannedEndAt: 1,
  actualStartAt: 1,
  actualEndAt: 1,
}

const UNPLANNED_PROJECTION = {
  _id: 1,
  workCenterId: 1,
  reasonId: 1,
  startAt: 1,
  endAt: 1,
  convertedToPlannedStopId: 1,
}

// The part of a planned stop the OEE counts: an open one runs to `to`, now or its planned end,
// whichever comes first; null when nothing of it is left
function plannedInterval(p: PlannedProjection, to: Date, now: Date): StopInterval | null {
  const startAt = p.actualStartAt ?? p.plannedStartAt
  if (!startAt) return null

  let endAt: Date
  if (p.actualEndAt) {
    endAt = p.actualEndAt
  } else {
    const capMs = Math.min(to.getTime(), now.getTime(), p.plannedEndAt.getTime())
    endAt = new Date(capMs)
  }
  if (endAt.getTime() > p.plannedEndAt.getTime()) endAt = p.plannedEndAt
  if (endAt.getTime() <= startAt.getTime()) return null

  return {
    _id: p._id.toString(),
    workCenterId: p.workCenterId.toString(),
    reasonId: p.reasonId.toString(),
    source: 'planned',
    start: startAt,
    end: endAt,
  }
}

// An open unplanned stop runs to `to`
function unplannedInterval(u: UnplannedProjection, to: Date): StopInterval | null {
  const startAt = u.startAt
  const endAt = u.endAt ?? to
  if (endAt.getTime() <= startAt.getTime()) return null

  return {
    _id: u._id.toString(),
    workCenterId: u.workCenterId.toString(),
    reasonId: u.reasonId ? u.reasonId.toString() : null,
    source: 'unplanned',
    start: startAt,
    end: endAt,
    linkedPlannedStopId: u.convertedToPlannedStopId ? u.convertedToPlannedStopId.toString() : null,
  }
}

export async function findStopsForOee(input: FindStopsInput): Promise<FindStopsResult> {
  const microStopObjId = await reasonService.getSystemReasonIdByCode('MICRO_STOP')
  const microStopReasonId = microStopObjId.toString()
  const wc = new Types.ObjectId(input.workCenterId)

  const plannedDocs = await PlannedStop.find({
    workCenterId: wc,
    status: { $in: ['active', 'closed'] },
    plannedStartAt: { $lt: input.to },
    $or: [
      { actualEndAt: { $gt: input.from } },
      { actualEndAt: null, plannedEndAt: { $gt: input.from } },
      { status: 'active' },
    ],
  })
    .select(PLANNED_PROJECTION)
    .lean<PlannedProjection[]>()

  const now = new Date()
  const planned: StopInterval[] = []
  for (const p of plannedDocs) {
    const interval = plannedInterval(p, input.to, now)
    if (interval) planned.push(interval)
  }

  const unplannedDocs = await UnplannedStop.find({
    workCenterId: wc,
    reasonId: { $ne: microStopObjId },
    startAt: { $lt: input.to },
    $or: [{ endAt: null }, { endAt: { $gt: input.from } }],
  })
    .select(UNPLANNED_PROJECTION)
    .lean<UnplannedProjection[]>()

  const unplanned: StopInterval[] = []
  for (const u of unplannedDocs) {
    const interval = unplannedInterval(u, input.to)
    if (interval) unplanned.push(interval)
  }

  return { planned, unplanned, microStopReasonId }
}

export type FindStopsBatchItem = {
  workCenterId: string
  from: Date
  to: Date
  // The planned stops on record between `to` and `end` come back in `upcoming`
  end?: Date
  // False when the item needs no unplanned stops; when no item needs them, none are read
  unplanned?: boolean
}

export type FindStopsBatchResult = FindStopsResult & {
  upcoming: Array<{ start: Date; end: Date }>
}

const after = (a: Date | null | undefined, b: Date) => a != null && a.getTime() > b.getTime()

/**
 * The stops of many items in one query per collection, one entry per item in item order. Each item
 * gets what findStopsForOee gives for its work center and range: the documents are read once, with
 * the widest bounds of the items, and each item's own conditions are applied to them here. Several
 * items may name the same work center with different ranges.
 */
export async function findStopsForOeeBatch(
  items: FindStopsBatchItem[],
): Promise<FindStopsBatchResult[]> {
  if (items.length === 0) return []
  const microStopObjId = await reasonService.getSystemReasonIdByCode('MICRO_STOP')
  const microStopReasonId = microStopObjId.toString()

  const earliest = (dates: Date[]) => new Date(Math.min(...dates.map(d => d.getTime())))
  const latest = (dates: Date[]) => new Date(Math.max(...dates.map(d => d.getTime())))
  const idsOf = (list: FindStopsBatchItem[]) =>
    [...new Set(list.map(i => i.workCenterId))].map(id => new Types.ObjectId(id))
  const unplannedItems = items.filter(i => i.unplanned !== false)
  const from = earliest(items.map(i => i.from))

  const [plannedDocs, unplannedDocs] = await Promise.all([
    PlannedStop.find({
      workCenterId: { $in: idsOf(items) },
      status: { $in: ['planned', 'active', 'closed'] },
      plannedStartAt: { $lt: latest(items.map(i => i.end ?? i.to)) },
      $or: [
        { actualEndAt: { $gt: from } },
        { actualEndAt: null, plannedEndAt: { $gt: from } },
        { status: 'active' },
      ],
    })
      .select(PLANNED_PROJECTION)
      .lean<PlannedProjection[]>(),
    unplannedItems.length > 0
      ? UnplannedStop.find({
          workCenterId: { $in: idsOf(unplannedItems) },
          reasonId: { $ne: microStopObjId },
          startAt: { $lt: latest(unplannedItems.map(i => i.to)) },
          $or: [{ endAt: null }, { endAt: { $gt: earliest(unplannedItems.map(i => i.from)) } }],
        })
          .select(UNPLANNED_PROJECTION)
          .lean<UnplannedProjection[]>()
      : Promise.resolve([] as UnplannedProjection[]),
  ])

  const byWorkCenter = <T extends { workCenterId: Types.ObjectId }>(docs: T[]) => {
    const grouped = new Map<string, T[]>()
    for (const doc of docs) {
      const id = doc.workCenterId.toString()
      const list = grouped.get(id)
      if (list) list.push(doc)
      else grouped.set(id, [doc])
    }
    return grouped
  }
  const plannedOf = byWorkCenter(plannedDocs)
  const unplannedOf = byWorkCenter(unplannedDocs)

  const now = new Date()
  return items.map(item => {
    const planned: StopInterval[] = []
    const upcoming: Array<{ start: Date; end: Date }> = []
    for (const p of plannedOf.get(item.workCenterId) ?? []) {
      const inRange =
        (p.status === 'active' || p.status === 'closed') &&
        p.plannedStartAt.getTime() < item.to.getTime() &&
        (after(p.actualEndAt, item.from) ||
          (p.actualEndAt == null && after(p.plannedEndAt, item.from)) ||
          p.status === 'active')
      const interval = inRange ? plannedInterval(p, item.to, now) : null
      if (interval) planned.push(interval)

      if (item.end && (p.status === 'planned' || p.status === 'active')) {
        const piece = clip(
          { start: p.actualStartAt ?? p.plannedStartAt, end: p.plannedEndAt },
          { start: item.to, end: item.end },
        )
        if (piece) upcoming.push(piece)
      }
    }
    upcoming.sort((a, b) => a.start.getTime() - b.start.getTime())

    const unplanned: StopInterval[] = []
    if (item.unplanned !== false) {
      for (const u of unplannedOf.get(item.workCenterId) ?? []) {
        const inRange =
          u.startAt.getTime() < item.to.getTime() && (u.endAt == null || after(u.endAt, item.from))
        const interval = inRange ? unplannedInterval(u, item.to) : null
        if (interval) unplanned.push(interval)
      }
    }

    return { planned, unplanned, upcoming, microStopReasonId }
  })
}
