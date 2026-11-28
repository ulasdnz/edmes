import mongoose, { Types } from 'mongoose'
import { describe, expect, it } from 'vitest'
import { JobOrder } from '../job-order/job-order.model.js'
import { Product } from '../product/product.model.js'
import { Uom } from '../uom/uom.model.js'
import { findWorkCenterJobs, lastEndPipeline } from './work-center-jobs.service.js'

const actor = new Types.ObjectId()
let seq = 0

const jobOrder = (workCenterId: Types.ObjectId, productId: Types.ObjectId, extra = {}) => ({
  code: `JO-${++seq}`,
  productId,
  workCenterId,
  targetQuantity: 100,
  createdBy: actor,
  ...extra,
})

const seedProduct = async () => {
  const uom = await Uom.create({ code: `U-${++seq}`, name: 'Piece', symbol: 'pcs' })
  return Product.create({
    code: `P-${seq}`,
    name: 'Widget',
    kind: 'finished',
    uomId: uom._id,
  })
}

const ids = (...wc: Types.ObjectId[]) => ({ workCenterIds: wc.map(id => id.toHexString()) })

describe('findWorkCenterJobs', () => {
  it('answers the running job and the last end of each work center', async () => {
    const product = await seedProduct()
    const [a, b, c] = [new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId()]
    const plannedStartAt = new Date('2026-10-28T05:00:00.000Z')
    const dueAt = new Date('2026-10-28T20:00:00.000Z')
    const startTime = new Date('2026-10-28T06:00:00.000Z')
    const running = await JobOrder.create(
      jobOrder(a, product._id, { plannedStartAt, dueAt, startTime, targetQuantity: 250 }),
    )
    const later = new Date('2026-10-27T14:00:00.000Z')
    await JobOrder.create(
      jobOrder(b, product._id, {
        startTime: new Date('2026-10-27T06:00:00.000Z'),
        endTime: new Date('2026-10-27T10:00:00.000Z'),
      }),
    )
    await JobOrder.create(
      jobOrder(b, product._id, { startTime: new Date('2026-10-27T11:00:00.000Z'), endTime: later }),
    )

    const result = await findWorkCenterJobs(ids(a, b, c))

    expect(result).toEqual({
      [a.toHexString()]: {
        running: {
          jobOrderId: running.id,
          code: running.code,
          productId: product.id,
          productCode: product.code,
          productName: 'Widget',
          uom: 'pcs',
          targetQuantity: 250,
          plannedStartAt,
          dueAt,
          startTime,
        },
        lastEndedAt: null,
      },
      [b.toHexString()]: { running: null, lastEndedAt: later },
      [c.toHexString()]: { running: null, lastEndedAt: null },
    })
  })

  it('answers a running job after its own earlier ended jobs with both fields', async () => {
    const product = await seedProduct()
    const wc = new Types.ObjectId()
    const ended = new Date('2026-10-27T10:00:00.000Z')
    await JobOrder.create(
      jobOrder(wc, product._id, {
        startTime: new Date('2026-10-27T06:00:00.000Z'),
        endTime: ended,
      }),
    )
    await JobOrder.create(
      jobOrder(wc, product._id, { startTime: new Date('2026-10-28T06:00:00.000Z') }),
    )

    const result = await findWorkCenterJobs(ids(wc))

    expect(result[wc.toHexString()]?.running?.targetQuantity).toBe(100)
    expect(result[wc.toHexString()]?.lastEndedAt).toEqual(ended)
  })

  it('does not report a planned job that has not started as running', async () => {
    const product = await seedProduct()
    const wc = new Types.ObjectId()
    await JobOrder.create(jobOrder(wc, product._id))

    expect(await findWorkCenterJobs(ids(wc))).toEqual({
      [wc.toHexString()]: { running: null, lastEndedAt: null },
    })
  })

  it('answers null for an unknown work center id', async () => {
    const wc = new Types.ObjectId()
    expect(await findWorkCenterJobs(ids(wc))).toEqual({
      [wc.toHexString()]: { running: null, lastEndedAt: null },
    })
  })

  it('keeps a running job whose product or unit is gone, with null product fields', async () => {
    const product = await seedProduct()
    const wc = new Types.ObjectId()
    await JobOrder.create(
      jobOrder(wc, product._id, { startTime: new Date('2026-10-28T06:00:00.000Z') }),
    )
    await Uom.deleteMany({})

    const noUnit = (await findWorkCenterJobs(ids(wc)))[wc.toHexString()]?.running
    expect(noUnit).toMatchObject({ productCode: product.code, productName: 'Widget', uom: null })

    await Product.deleteMany({})
    const noProduct = (await findWorkCenterJobs(ids(wc)))[wc.toHexString()]?.running
    expect(noProduct).toMatchObject({ productCode: null, productName: null, uom: null })
  })

  it('has the partial index on ended job orders', async () => {
    const indexes = await JobOrder.collection.indexes()
    const index = indexes.find(i => i.name === 'workCenterId_1_endTime_-1_ended')
    expect(index?.key).toEqual({ workCenterId: 1, endTime: -1 })
    expect(index?.partialFilterExpression).toEqual({ endTime: { $type: 'date' } })
  })

  // 20 work centers with 5,000 ended jobs each. The last end of every one must come from the
  // index alone: one aggregation, a DISTINCT_SCAN, one document per work center.
  it('reads the last end of 20 work centers with 5,000 ended jobs each in one DISTINCT_SCAN', async () => {
    const productId = new Types.ObjectId()
    const workCenters = Array.from({ length: 20 }, () => new Types.ObjectId())
    const base = new Date('2026-01-01T00:00:00.000Z').getTime()
    const docs = []
    for (const wc of workCenters) {
      for (let k = 0; k < 5000; k++) {
        const start = new Date(base + k * 3_600_000)
        docs.push(
          jobOrder(wc, productId, {
            startTime: start,
            endTime: new Date(start.getTime() + 3_000_000),
            createdAt: start,
            updatedAt: start,
          }),
        )
      }
    }
    await JobOrder.collection.insertMany(docs)

    const db = mongoose.connection.db as mongoose.mongo.Db
    await db.command({ profile: 0 })
    await db
      .collection('system.profile')
      .drop()
      .catch(() => undefined)
    await db.command({ profile: 2 })
    const result = await findWorkCenterJobs({
      workCenterIds: workCenters.map(w => w.toHexString()),
    })
    await db.command({ profile: 0 })

    const expected = new Date(base + 4999 * 3_600_000 + 3_000_000)
    for (const wc of workCenters) {
      expect(result[wc.toHexString()]).toEqual({ running: null, lastEndedAt: expected })
    }
    const ns = `${db.databaseName}.${JobOrder.collection.collectionName}`
    const ops = await db.collection('system.profile').find({ ns }).toArray()
    const aggregates = ops.filter(op => op.command?.aggregate)
    expect(aggregates).toHaveLength(1)
    const [aggregate] = aggregates
    expect(aggregate.planSummary).toContain('DISTINCT_SCAN')
    expect(aggregate.planSummary).toContain('{ workCenterId: 1, endTime: -1 }')
    const explain = await JobOrder.aggregate(lastEndPipeline(workCenters)).explain('queryPlanner')
    expect(JSON.stringify(explain)).toContain('"indexName":"workCenterId_1_endTime_-1_ended"')
    expect(aggregate.docsExamined).toBeLessThanOrEqual(20)
    expect(ops.filter(op => op.command?.find)).toHaveLength(1)
  })
})
