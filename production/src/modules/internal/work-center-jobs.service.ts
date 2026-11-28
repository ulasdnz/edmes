import { type PipelineStage, Types } from 'mongoose'
import { JobOrder } from '../job-order/job-order.model.js'
import { Product } from '../product/product.model.js'
import { Uom } from '../uom/uom.model.js'
import type { WorkCenterJobsBatchInput } from './work-center-jobs.validators.js'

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

type RunningDoc = {
  _id: Types.ObjectId
  code: string
  productId: Types.ObjectId
  workCenterId: Types.ObjectId
  targetQuantity: number
  plannedStartAt: Date | null
  dueAt: Date | null
  startTime: Date
}

export const lastEndPipeline = (ids: Types.ObjectId[]): PipelineStage[] => [
  { $match: { workCenterId: { $in: ids }, endTime: { $type: 'date' } } },
  { $sort: { workCenterId: 1, endTime: -1 } },
  { $group: { _id: '$workCenterId', lastEndedAt: { $first: '$endTime' } } },
]

// The running job order and the last end of every work center, in a fixed number of queries.
// A work center has at most one running job order (unique partial index on { workCenterId }).
// A job order's product and unit cannot be deleted while it exists, so a missing one is not
// expected; the running job is still answered, with null for what cannot be found.
export async function findWorkCenterJobs({
  workCenterIds,
}: WorkCenterJobsBatchInput): Promise<Record<string, WorkCenterJobs>> {
  const ids = workCenterIds.map(id => new Types.ObjectId(id))

  const [runningDocs, lastEnds] = await Promise.all([
    JobOrder.find({ workCenterId: { $in: ids }, startTime: { $type: 'date' }, endTime: null })
      .select('_id code productId workCenterId targetQuantity plannedStartAt dueAt startTime')
      .lean<RunningDoc[]>(),
    JobOrder.aggregate<{ _id: Types.ObjectId; lastEndedAt: Date }>(lastEndPipeline(ids)),
  ])

  const productIds = runningDocs.map(d => d.productId)
  const products = productIds.length
    ? await Product.find({ _id: { $in: productIds } })
        .select('_id code name uomId')
        .lean<Array<{ _id: Types.ObjectId; code: string; name: string; uomId: Types.ObjectId }>>()
    : []
  const uomIds = products.map(p => p.uomId)
  const uoms = uomIds.length
    ? await Uom.find({ _id: { $in: uomIds } })
        .select('_id symbol')
        .lean<Array<{ _id: Types.ObjectId; symbol: string }>>()
    : []

  const productById = new Map(products.map(p => [p._id.toString(), p]))
  const symbolByUomId = new Map(uoms.map(u => [u._id.toString(), u.symbol]))
  const runningByWc = new Map(runningDocs.map(d => [d.workCenterId.toString(), d]))
  const lastEndByWc = new Map(lastEnds.map(r => [r._id.toString(), r.lastEndedAt]))

  const result: Record<string, WorkCenterJobs> = {}
  for (const id of workCenterIds) {
    const doc = runningByWc.get(id)
    const product = doc ? productById.get(doc.productId.toString()) : undefined
    result[id] = {
      running: doc
        ? {
            jobOrderId: doc._id.toString(),
            code: doc.code,
            productId: doc.productId.toString(),
            productCode: product?.code ?? null,
            productName: product?.name ?? null,
            uom: (product && symbolByUomId.get(product.uomId.toString())) ?? null,
            targetQuantity: doc.targetQuantity,
            plannedStartAt: doc.plannedStartAt,
            dueAt: doc.dueAt,
            startTime: doc.startTime,
          }
        : null,
      lastEndedAt: lastEndByWc.get(id) ?? null,
    }
  }
  return result
}
