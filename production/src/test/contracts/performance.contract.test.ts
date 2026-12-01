// Provider side of the contract with performance/src/lib/internal-api/production.client.ts.
// Performance stubs these endpoints in its own tests, so these tests replay its real requests
// against the real production app and assert the fields it reads.
import { INTERNAL_TOKEN_HEADER } from '@mes/auth'
import type { Express } from 'express'
import { Types } from 'mongoose'
import request from 'supertest'
import { beforeAll, describe, expect, it } from 'vitest'
import { initExpress } from '../../core/loaders/express.js'
import { JobOrder } from '../../modules/job-order/job-order.model.js'
import { Product } from '../../modules/product/product.model.js'
import { ProductStandard } from '../../modules/product-standard/product-standard.model.js'
import { QuantityAdjustment } from '../../modules/quantity-adjustment/quantity-adjustment.model.js'
import { ScrapEntry } from '../../modules/scrap-entry/scrap-entry.model.js'
import { Uom } from '../../modules/uom/uom.model.js'

const INTERNAL_TOKEN = process.env.INTERNAL_API_TOKEN as string
const actor = new Types.ObjectId()
const workCenterId = new Types.ObjectId()
const productId = new Types.ObjectId()
const shiftId = new Types.ObjectId()

const from = new Date('2026-10-28T06:00:00.000Z')
const to = new Date('2026-10-28T14:00:00.000Z')
const at = (hour: number, minute = 0) => new Date(Date.UTC(2026, 9, 28, hour, minute)).toISOString()

let app: Express
let seq = 0

beforeAll(async () => {
  app = await initExpress()
})

type Layer = {
  path?: string
  matchers?: Array<(p: string) => unknown>
  route?: { path: string }
  handle?: { stack?: Layer[] }
}

// Every route path of the routers mounted under `prefix`, found in the app's router stack. The
// public router authenticates before it routes, so a request cannot tell a missing route from a
// rejected token.
const routePathsMountedAt = (prefix: string): string[] => {
  const paths: string[] = []
  const walk = (stack: Layer[]) => {
    for (const layer of stack) {
      if (layer.route) paths.push(layer.route.path)
      else if (layer.handle?.stack) walk(layer.handle.stack)
    }
  }
  const stack = (app as unknown as { router: { stack: Layer[] } }).router.stack
  for (const layer of stack) {
    if (layer.matchers?.[0]?.(prefix + '/x') && layer.handle?.stack) walk(layer.handle.stack)
  }
  return paths
}

const internal = () => ({ [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN })

// The product every job order here makes, with its unit
const seedProductUnit = async () => {
  const uom = await Uom.create({ code: `U-${++seq}`, name: 'Piece', symbol: 'pcs' })
  await Product.create({
    _id: productId,
    code: `P-${seq}`,
    name: 'Widget',
    kind: 'finished',
    uomId: uom._id,
  })
}

const createJobOrder = (doc: Record<string, unknown>) =>
  JobOrder.create({
    code: `JO-${++seq}`,
    productId,
    workCenterId,
    targetQuantity: 100,
    createdBy: actor,
    ...doc,
  })

describe('GET /internal/v1/job-order-windows (performance findStartedJobOrders)', () => {
  // Same query string performance builds in findStartedJobOrders.
  const performanceQuery = (wcId: Types.ObjectId) =>
    new URLSearchParams({
      workCenterId: wcId.toHexString(),
      from: from.toISOString(),
      to: to.toISOString(),
    })

  it('rejects a call without the internal token', async () => {
    const res = await request(app).get(
      `/internal/v1/job-order-windows?${performanceQuery(workCenterId)}`,
    )
    expect(res.status).toBe(401)
  })

  it('returns every started job order overlapping the window, oldest first, with the fields performance reads', async () => {
    await seedProductUnit()
    const finished = await createJobOrder({ startTime: at(5), endTime: at(7) })
    const running = await createJobOrder({ startTime: at(9), endTime: null })
    await createJobOrder({ startTime: null })
    await createJobOrder({ startTime: at(2), endTime: at(4) })
    await createJobOrder({ workCenterId: new Types.ObjectId(), startTime: at(8) })

    const res = await request(app)
      .get(`/internal/v1/job-order-windows?${performanceQuery(workCenterId)}`)
      .set(internal())

    expect(res.status, JSON.stringify(res.body.error)).toBe(200)
    expect(res.body.data).toEqual([
      {
        _id: finished.id,
        workCenterId: workCenterId.toHexString(),
        productId: productId.toHexString(),
        uom: 'pcs',
        startTime: at(5),
        endTime: at(7),
      },
      {
        _id: running.id,
        workCenterId: workCenterId.toHexString(),
        productId: productId.toHexString(),
        uom: 'pcs',
        startTime: at(9),
        endTime: null,
      },
    ])
  })

  it('rejects a window whose end is not after its start', async () => {
    const query = new URLSearchParams({
      workCenterId: workCenterId.toHexString(),
      from: to.toISOString(),
      to: from.toISOString(),
    })

    const res = await request(app).get(`/internal/v1/job-order-windows?${query}`).set(internal())

    expect(res.status).toBe(400)
  })
})

describe('POST /internal/v1/product-standards/timelines:batch (performance timelines)', () => {
  const timelinesRequest = (jobOrderId: Types.ObjectId) => ({
    items: [
      {
        jobOrderId: jobOrderId.toHexString(),
        workCenterId: workCenterId.toHexString(),
        productId: productId.toHexString(),
        from: from.toISOString(),
        to: to.toISOString(),
      },
    ],
  })

  it('returns every standard field performance reads, including idealSpeed', async () => {
    await ProductStandard.create({
      productId,
      workCenterId,
      validFrom: new Date('2026-10-01T00:00:00.000Z'),
      idealOutputPerMinute: 12,
      counterMultiplier: 2,
      idealSpeed: 600,
      createdBy: actor,
    })
    const jobOrderId = new Types.ObjectId()

    const res = await request(app)
      .post('/internal/v1/product-standards/timelines:batch')
      .set(internal())
      .send(timelinesRequest(jobOrderId))

    expect(res.status).toBe(200)
    expect(res.body.data.items).toHaveLength(1)
    const [item] = res.body.data.items
    expect(item).toMatchObject({ jobOrderId: jobOrderId.toHexString(), qualityFlags: [] })
    expect(item.standards).toHaveLength(1)
    expect(item.standards[0]).toMatchObject({
      validFrom: '2026-10-01T00:00:00.000Z',
      idealOutputPerMinute: 12,
      counterMultiplier: 2,
      idealSpeed: 600,
    })
    expect(typeof item.standards[0]._id).toBe('string')
  })

  it('flags an interval without a standard', async () => {
    const jobOrderId = new Types.ObjectId()

    const res = await request(app)
      .post('/internal/v1/product-standards/timelines:batch')
      .set(internal())
      .send(timelinesRequest(jobOrderId))

    expect(res.status).toBe(200)
    expect(res.body.data.items[0]).toMatchObject({
      jobOrderId: jobOrderId.toHexString(),
      standards: [],
      qualityFlags: ['no_standard_for_interval'],
    })
  })
})

describe('POST /internal/v1/job-order-records:batch (performance quality records)', () => {
  it('groups quantity adjustments and scrap entries by job order with the fields performance reads', async () => {
    const jobOrderId = new Types.ObjectId()
    const reasonId = new Types.ObjectId()
    const adjustment = await QuantityAdjustment.create({
      jobOrderId,
      workCenterId,
      productId,
      shiftId,
      amount: 5,
      time: at(8),
      reason: 'manual_count',
      createdBy: actor,
    })
    const scrap = await ScrapEntry.create({
      jobOrderId,
      workCenterId,
      productId,
      shiftId,
      amount: 2,
      startTime: at(9),
      endTime: at(10),
      reasonId,
      createdBy: actor,
    })

    const res = await request(app)
      .post('/internal/v1/job-order-records:batch')
      .set(internal())
      .send({
        items: [
          { jobOrderId: jobOrderId.toHexString(), from: from.toISOString(), to: to.toISOString() },
        ],
        include: ['quantity_adjustments', 'scrap_entries'],
      })

    expect(res.status).toBe(200)
    const key = jobOrderId.toHexString()
    expect(res.body.data.quantityAdjustmentsByJobOrderId[key]).toEqual([
      expect.objectContaining({ _id: adjustment.id, amount: 5, time: at(8) }),
    ])
    expect(res.body.data.scrapEntriesByJobOrderId[key]).toEqual([
      expect.objectContaining({
        _id: scrap.id,
        amount: 2,
        reasonId: reasonId.toHexString(),
        startTime: at(9),
        endTime: at(10),
      }),
    ])
  })
})

describe('POST /internal/v1/work-center-jobs:batch (performance findWorkCenterJobs)', () => {
  const post = (body: unknown, headers: Record<string, string> = internal()) =>
    request(app)
      .post('/internal/v1/work-center-jobs:batch')
      .set(headers)
      .send(body as object)

  it('answers the running job and the last end per work center with the fields performance reads', async () => {
    const uom = await Uom.create({ code: 'PCS', name: 'Piece', symbol: 'pcs' })
    const product = await Product.create({
      code: 'P-WCJ',
      name: 'Bracket',
      kind: 'finished',
      uomId: uom._id,
    })
    const [a, b, c] = [new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId()]
    const running = await createJobOrder({
      workCenterId: a,
      productId: product._id,
      targetQuantity: 40,
      plannedStartAt: at(5),
      dueAt: at(20),
      startTime: at(6),
    })
    await createJobOrder({ workCenterId: b, startTime: at(1), endTime: at(2) })
    await createJobOrder({ workCenterId: b, startTime: at(3), endTime: at(4) })

    const res = await post({ workCenterIds: [a, b, c].map(id => id.toHexString()) })

    expect(res.status).toBe(200)
    expect(res.body.data[a.toHexString()]).toEqual({
      running: {
        jobOrderId: running.id,
        code: running.code,
        productId: product.id,
        productCode: 'P-WCJ',
        productName: 'Bracket',
        uom: 'pcs',
        targetQuantity: 40,
        plannedStartAt: at(5),
        dueAt: at(20),
        startTime: at(6),
      },
      lastEndedAt: null,
    })
    expect(res.body.data[b.toHexString()]).toEqual({ running: null, lastEndedAt: at(4) })
    expect(res.body.data[c.toHexString()]).toEqual({ running: null, lastEndedAt: null })
  })

  it('rejects 201 ids, duplicates and a call without the internal token', async () => {
    const ids = Array.from({ length: 201 }, () => new Types.ObjectId().toHexString())
    expect((await post({ workCenterIds: ids })).status).toBe(400)
    const id = ids[0] as string
    expect((await post({ workCenterIds: [id, id] })).status).toBe(400)
    expect((await post({ workCenterIds: [id] }, {})).status).toBe(401)
  })

  it('exists only on the internal router', () => {
    expect(routePathsMountedAt('/internal/v1')).toContain('/work-center-jobs:batch')
    expect(routePathsMountedAt('/api/v1')).not.toContain('/work-center-jobs:batch')
  })
})

describe('POST /internal/v1/job-order-windows:batch (performance findJobWindowsBatch)', () => {
  const post = (body: unknown, headers: Record<string, string> = internal()) =>
    request(app)
      .post('/internal/v1/job-order-windows:batch')
      .set(headers)
      .send(body as object)

  it('answers each work center the same list as the single route', async () => {
    await seedProductUnit()
    const [a, b, c] = [new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId()]
    await createJobOrder({ workCenterId: a, startTime: at(4), endTime: at(7) })
    await createJobOrder({ workCenterId: a, startTime: at(8), endTime: at(10) })
    await createJobOrder({ workCenterId: a, startTime: at(11) })
    await createJobOrder({ workCenterId: b, startTime: at(1), endTime: at(5) })
    const items = [a, b, c].map(wc => ({
      workCenterId: wc.toHexString(),
      from: from.toISOString(),
      to: to.toISOString(),
    }))

    const res = await post({ items })

    expect(res.status).toBe(200)
    expect(Object.keys(res.body.data).sort()).toEqual(items.map(i => i.workCenterId).sort())
    for (const item of items) {
      const single = await request(app)
        .get(`/internal/v1/job-order-windows?${new URLSearchParams(item)}`)
        .set(internal())
      expect(res.body.data[item.workCenterId]).toEqual(single.body.data)
    }
    expect(res.body.data[a.toHexString()]).toHaveLength(3)
    expect(res.body.data[a.toHexString()][0]).toMatchObject({ uom: 'pcs' })
    expect(res.body.data[c.toHexString()]).toEqual([])
  })

  it('rejects 0 and 201 items, offset-less instants and a call without the internal token', async () => {
    const item = (workCenterId = new Types.ObjectId().toHexString()) => ({
      workCenterId,
      from: from.toISOString(),
      to: to.toISOString(),
    })
    expect((await post({ items: [] })).status).toBe(400)
    expect((await post({ items: Array.from({ length: 201 }, () => item()) })).status).toBe(400)
    expect((await post({ items: [{ ...item(), from: '2026-10-28T06:00:00' }] })).status).toBe(400)
    expect((await post({ items: [item()] }, {})).status).toBe(401)
  })

  it('exists only on the internal router', () => {
    expect(routePathsMountedAt('/internal/v1')).toContain('/job-order-windows:batch')
    expect(routePathsMountedAt('/api/v1')).not.toContain('/job-order-windows:batch')
  })
})
