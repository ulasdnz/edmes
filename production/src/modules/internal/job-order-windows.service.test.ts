import mongoose, { Types } from 'mongoose'
import { describe, expect, it } from 'vitest'
import { JobOrder } from '../job-order/job-order.model.js'
import { Product } from '../product/product.model.js'
import { Uom } from '../uom/uom.model.js'
import { findJobOrderWindows, findJobOrderWindowsBatch } from './job-order-windows.service.js'

const HOUR = 3_600_000
const workCenterId = new Types.ObjectId()
const productId = new Types.ObjectId()
const actor = new Types.ObjectId()
let seq = 0

const jobOrder = (startTime: Date | null, endTime: Date | null) => ({
  code: `JO-${++seq}`,
  productId,
  workCenterId,
  targetQuantity: 100,
  startTime,
  endTime,
  createdBy: actor,
})

const query = (from: Date, to: Date) =>
  findJobOrderWindows({ workCenterId: workCenterId.toHexString(), from, to })

describe('findJobOrderWindows', () => {
  const from = new Date('2026-10-28T06:00:00.000Z')
  const to = new Date('2026-10-28T14:00:00.000Z')

  it('includes a job order that started long before the window and is still running', async () => {
    const running = await JobOrder.create(jobOrder(new Date('2025-01-01T00:00:00.000Z'), null))

    const windows = await query(from, to)

    expect(windows.map(w => w._id)).toEqual([running.id])
  })

  it('treats the window as half open: [from, to)', async () => {
    await JobOrder.create(jobOrder(new Date('2026-10-28T05:00:00.000Z'), from))
    const atFrom = await JobOrder.create(jobOrder(from, new Date('2026-10-28T07:00:00.000Z')))
    await JobOrder.create(jobOrder(to, null))

    const windows = await query(from, to)

    expect(windows.map(w => w._id)).toEqual([atFrom.id])
  })

  // A work center collects years of job orders. An OEE query must not scan that history,
  // whether it asks for the current shift or a shift a year ago.
  it('examines no more index keys than it returns, however long the history is', async () => {
    const now = new Date('2026-10-29T12:00:00.000Z').getTime()
    const history = []
    for (let k = 1; k <= 2 * 365 * 24; k++) {
      const start = new Date(now - k * HOUR)
      history.push(jobOrder(start, new Date(start.getTime() + 55 * 60_000)))
    }
    await JobOrder.collection.insertMany(history)

    const db = mongoose.connection.db as mongoose.mongo.Db
    await db.command({ profile: 0 })
    await db
      .collection('system.profile')
      .drop()
      .catch(() => undefined)
    await db.command({ profile: 2 })
    const currentShift = await query(new Date(now - 8 * HOUR), new Date(now))
    const yearAgo = now - 365 * 24 * HOUR
    const shiftYearAgo = await query(new Date(yearAgo - 8 * HOUR), new Date(yearAgo))
    await db.command({ profile: 0 })

    expect(currentShift).toHaveLength(8)
    expect(shiftYearAgo).toHaveLength(8)
    const ops = await db
      .collection('system.profile')
      .find({ ns: `${db.databaseName}.${JobOrder.collection.collectionName}`, op: 'query' })
      .toArray()
    expect(ops.length).toBeGreaterThan(0)
    for (const op of ops) {
      expect(op.planSummary).toContain('IXSCAN')
      expect(op.keysExamined).toBeLessThanOrEqual(op.nreturned + 1)
    }
  })
})

describe('findJobOrderWindowsBatch', () => {
  const from = new Date('2026-10-28T06:00:00.000Z')
  const to = new Date('2026-10-28T14:00:00.000Z')
  const wcs = Array.from({ length: 4 }, () => new Types.ObjectId())
  const doc = (wc: Types.ObjectId, startTime: Date | null, endTime: Date | null) => ({
    ...jobOrder(startTime, endTime),
    workCenterId: wc,
  })
  const single = (wc: Types.ObjectId, f = from, t = to) =>
    findJobOrderWindows({ workCenterId: wc.toHexString(), from: f, to: t })

  it('answers for each work center what the single route answers, edges included', async () => {
    const [a, b, c] = wcs as [Types.ObjectId, Types.ObjectId, Types.ObjectId]
    // a: one started before the window and still running
    await JobOrder.create(doc(a, new Date('2026-10-27T00:00:00.000Z'), null))
    // b: ended exactly at from (out), ended inside, started at to (out), planned (never started)
    await JobOrder.create(doc(b, new Date('2026-10-28T04:00:00.000Z'), from))
    await JobOrder.create(doc(b, from, new Date('2026-10-28T09:00:00.000Z')))
    await JobOrder.create(
      doc(b, new Date('2026-10-28T10:00:00.000Z'), new Date('2026-10-28T20:00:00.000Z')),
    )
    await JobOrder.create(doc(b, to, null))
    await JobOrder.create(doc(b, null, null))
    // c: no job orders at all; d: not asked for but has a job order
    await JobOrder.create(doc(wcs[3] as Types.ObjectId, from, null))

    const items = [a, b, c].map(wc => ({ workCenterId: wc.toHexString(), from, to }))
    const batch = await findJobOrderWindowsBatch({ items })

    expect(Object.keys(batch).sort()).toEqual(items.map(i => i.workCenterId).sort())
    for (const wc of [a, b, c]) expect(batch[wc.toHexString()]).toEqual(await single(wc))
    expect(batch[a.toHexString()]).toHaveLength(1)
    expect(batch[b.toHexString()]).toHaveLength(2)
    expect(batch[c.toHexString()]).toEqual([])
  })

  it('applies each item its own range', async () => {
    const [a, b] = wcs as [Types.ObjectId, Types.ObjectId]
    const early = new Date('2026-10-28T00:00:00.000Z')
    await JobOrder.create(
      doc(a, new Date('2026-10-28T01:00:00.000Z'), new Date('2026-10-28T02:00:00.000Z')),
    )
    await JobOrder.create(
      doc(b, new Date('2026-10-28T01:00:00.000Z'), new Date('2026-10-28T02:00:00.000Z')),
    )

    const batch = await findJobOrderWindowsBatch({
      items: [
        { workCenterId: a.toHexString(), from: early, to: from },
        { workCenterId: b.toHexString(), from, to },
      ],
    })

    expect(batch[a.toHexString()]).toHaveLength(1)
    expect(batch[b.toHexString()]).toEqual([])
  })

  it('reads all items in two queries that examine no more keys than they return, after plans were cached on a small collection', async () => {
    const items = []
    const now = new Date('2026-10-29T12:00:00.000Z').getTime()
    const history = []
    for (const wc of wcs) {
      items.push({
        workCenterId: wc.toHexString(),
        from: new Date(now - 8 * HOUR),
        to: new Date(now),
      })
      for (let k = 1; k <= 2 * 365 * 24; k++) {
        const start = new Date(now - k * HOUR)
        history.push(doc(wc, start, new Date(start.getTime() + 55 * 60_000)))
      }
    }
    await JobOrder.collection.insertMany(history)

    const db = mongoose.connection.db as mongoose.mongo.Db
    await db.command({ profile: 0 })
    await db
      .collection('system.profile')
      .drop()
      .catch(() => undefined)
    await db.command({ profile: 2 })
    const batch = await findJobOrderWindowsBatch({ items })
    await db.command({ profile: 0 })

    for (const item of items) expect(batch[item.workCenterId]).toHaveLength(8)
    const ops = await db
      .collection('system.profile')
      .find({ ns: `${db.databaseName}.${JobOrder.collection.collectionName}`, op: 'query' })
      .toArray()
    expect(ops).toHaveLength(2)
    for (const op of ops) {
      expect(op.planSummary).toContain('IXSCAN')
      expect(op.keysExamined).toBeLessThanOrEqual(op.nreturned + 1)
    }
  })
})

describe('the unit of each job order window', () => {
  const from = new Date('2026-10-28T06:00:00.000Z')
  const to = new Date('2026-10-28T14:00:00.000Z')

  const seedProduct = async (symbol: string) => {
    const uom = await Uom.create({ code: `U-${++seq}`, name: symbol, symbol })
    return Product.create({ code: `P-${seq}`, name: 'Widget', kind: 'finished', uomId: uom._id })
  }
  const run = (wc: Types.ObjectId, product: Types.ObjectId, start: Date, end: Date | null) =>
    JobOrder.create({ ...jobOrder(start, end), workCenterId: wc, productId: product })

  it("carries the symbol of the product's unit, in the single and the batch answer alike", async () => {
    const [pcs, m] = [await seedProduct('pcs'), await seedProduct('m')]
    const [a, b] = [new Types.ObjectId(), new Types.ObjectId()]
    await run(
      a,
      pcs._id,
      new Date('2026-10-28T05:00:00.000Z'),
      new Date('2026-10-28T09:00:00.000Z'),
    )
    await run(a, m._id, new Date('2026-10-28T09:00:00.000Z'), null)
    await run(b, m._id, new Date('2026-10-28T07:00:00.000Z'), null)

    const single = await findJobOrderWindows({ workCenterId: a.toHexString(), from, to })
    const batch = await findJobOrderWindowsBatch({
      items: [a, b].map(wc => ({ workCenterId: wc.toHexString(), from, to })),
    })

    expect(single.map(w => w.uom)).toEqual(['pcs', 'm'])
    expect(batch[a.toHexString()]).toEqual(single)
    expect(batch[b.toHexString()]?.map(w => w.uom)).toEqual(['m'])
  })

  it('answers uom null when the product or its unit cannot be found', async () => {
    const product = await seedProduct('pcs')
    await Uom.deleteOne({ _id: product.uomId })
    const wc = new Types.ObjectId()
    await run(wc, new Types.ObjectId(), from, new Date('2026-10-28T07:00:00.000Z'))
    await run(wc, product._id, new Date('2026-10-28T08:00:00.000Z'), null)

    const windows = await findJobOrderWindows({ workCenterId: wc.toHexString(), from, to })

    expect(windows).toHaveLength(2)
    expect(windows.map(w => w.uom)).toEqual([null, null])
  })

  it('reads products and units with one find each, however many work centers it answers', async () => {
    const products = [await seedProduct('pcs'), await seedProduct('m'), await seedProduct('box')]
    const wcs = Array.from({ length: 6 }, () => new Types.ObjectId())
    for (const [i, wc] of wcs.entries()) {
      await run(wc, (products[i % 3] as (typeof products)[number])._id, from, null)
    }

    const db = mongoose.connection.db as mongoose.mongo.Db
    await db.command({ profile: 0 })
    await db
      .collection('system.profile')
      .drop()
      .catch(() => undefined)
    await db.command({ profile: 2 })
    const batch = await findJobOrderWindowsBatch({
      items: wcs.map(wc => ({ workCenterId: wc.toHexString(), from, to })),
    })
    await db.command({ profile: 0 })

    expect(wcs.map(wc => batch[wc.toHexString()]?.[0]?.uom)).toEqual([
      'pcs',
      'm',
      'box',
      'pcs',
      'm',
      'box',
    ])
    for (const model of [Product, Uom]) {
      const ops = await db
        .collection('system.profile')
        .find({ ns: `${db.databaseName}.${model.collection.collectionName}`, op: 'query' })
        .toArray()
      expect(ops).toHaveLength(1)
    }
  })
})
