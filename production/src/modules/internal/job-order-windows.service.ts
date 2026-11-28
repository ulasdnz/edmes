import type { Types } from 'mongoose'
import { JobOrder } from '../job-order/job-order.model.js'
import type {
  JobOrderWindowsBatchInput,
  JobOrderWindowsQuery,
} from './job-order-windows.validators.js'

export interface JobOrderWindow {
  _id: string
  workCenterId: string
  productId: string
  startTime: Date
  endTime: Date | null
}

type WindowDoc = {
  _id: Types.ObjectId
  workCenterId: Types.ObjectId
  productId: Types.ObjectId
  startTime: Date
  endTime: Date | null
}

const projection = '_id workCenterId productId startTime endTime'

const toWindow = (doc: WindowDoc): JobOrderWindow => ({
  _id: doc._id.toString(),
  workCenterId: doc.workCenterId.toString(),
  productId: doc.productId.toString(),
  startTime: doc.startTime,
  endTime: doc.endTime,
})

// Started job orders of a work center that overlap [from, to), oldest first.
// Job orders on a work center never overlap (start and end reject it), so only the last one
// started before `from` can reach into the window and every other match started inside it.
// Both lookups are bounded scans on { workCenterId, startTime, endTime }: the cost follows the
// result size, not the length of the work center's history.
export async function findJobOrderWindows({
  workCenterId,
  from,
  to,
}: JobOrderWindowsQuery): Promise<JobOrderWindow[]> {
  const [before, inside] = await Promise.all([
    JobOrder.findOne({ workCenterId, startTime: { $lt: from } })
      .sort({ startTime: -1 })
      .select(projection)
      .lean<WindowDoc>(),
    JobOrder.find({
      workCenterId,
      startTime: { $gte: from, $lt: to },
      $or: [{ endTime: null }, { endTime: { $gt: from } }],
    })
      .sort({ startTime: 1 })
      .select(projection)
      .lean<WindowDoc[]>(),
  ])

  const reachesIn = before !== null && (before.endTime === null || before.endTime > from)
  return (reachesIn ? [before, ...inside] : inside).map(toWindow)
}

// The windows of many work centers, each list equal to findJobOrderWindows for the same work
// center and range, in two queries however many work centers it asks for: ended job orders that
// ended after `from` (the { workCenterId, endTime } ended index) and the running one (the unique
// { workCenterId } index), both started before `to`. Each is one `$or` of per-item clauses.
// Both name their index. MongoDB plans every `$or` clause on its own and keeps the plan of a
// clause shape; one chosen while a collection was small (both indexes tie) stays and later scans
// every key started before `to`. A hint fails loudly if a clause cannot use its index, instead.
export async function findJobOrderWindowsBatch({
  items,
}: JobOrderWindowsBatchInput): Promise<Record<string, JobOrderWindow[]>> {
  const result: Record<string, JobOrderWindow[]> = {}
  for (const { workCenterId } of items) result[workCenterId] = []

  const [ended, running] = await Promise.all([
    JobOrder.find({
      $or: items.map(({ workCenterId, from, to }) => ({
        workCenterId,
        startTime: { $lt: to },
        endTime: { $gt: from, $type: 'date' },
      })),
    })
      .hint('workCenterId_1_endTime_-1_ended')
      .select(projection)
      .lean<WindowDoc[]>(),
    JobOrder.find({
      $or: items.map(({ workCenterId, to }) => ({
        workCenterId,
        startTime: { $type: 'date', $lt: to },
        endTime: null,
      })),
    })
      .hint('workCenterId_1')
      .select(projection)
      .lean<WindowDoc[]>(),
  ])

  const docs = [...ended, ...running].sort((a, b) => a.startTime.getTime() - b.startTime.getTime())
  for (const doc of docs) {
    const window = toWindow(doc)
    const bucket = result[window.workCenterId]
    if (bucket) bucket.push(window)
  }
  return result
}
