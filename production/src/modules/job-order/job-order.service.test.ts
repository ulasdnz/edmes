import { profileOperations } from '@mes/testing'
import { Types } from 'mongoose'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { emitJobOrderEnded, emitJobOrderStarted, emitJobOrderUpdated } from '../../jobs/events.js'
import { Product } from '../product/product.model.js'
import { ProductStandard } from '../product-standard/product-standard.model.js'
import { ProductionPlan } from '../production-plan/production-plan.model.js'
import { QuantityAdjustment } from '../quantity-adjustment/quantity-adjustment.model.js'
import { ScrapEntry } from '../scrap-entry/scrap-entry.model.js'
import { Uom } from '../uom/uom.model.js'
import { JobOrder } from './job-order.model.js'
import * as service from './job-order.service.js'

vi.mock('../../jobs/events.js', () => ({
  emitJobOrderCreated: vi.fn(),
  emitJobOrderUpdated: vi.fn(),
  emitJobOrderStarted: vi.fn(),
  emitJobOrderEnded: vi.fn(),
  emitJobOrderDeleted: vi.fn(),
}))

const mockGetWorkCenterInfo = vi.fn()
vi.mock('../../lib/internal-api.js', () => ({
  getWorkCenterInfo: (...args: unknown[]) => mockGetWorkCenterInfo(...args),
  getUserWorkCenterIds: vi.fn(),
}))

const userId = new Types.ObjectId().toString()
const workCenterId = new Types.ObjectId()
let defaultProductId: string

async function seed() {
  const uom = await Uom.create({ code: `U-${Date.now()}`, name: 'Piece', symbol: 'pc' })
  const product = await Product.create({
    code: `P-${Date.now()}`,
    name: 'Test Product',
    kind: 'finished',
    uomId: uom._id,
  })
  defaultProductId = product._id.toString()

  await ProductStandard.create({
    productId: product._id,
    workCenterId,
    validFrom: new Date('2020-01-01'),
    idealOutputPerMinute: 10,
    counterMultiplier: 2,
    createdBy: userId,
  })
}

const buildInput = (overrides: Record<string, unknown> = {}) => ({
  code: `JO-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
  productId: defaultProductId,
  workCenterId: workCenterId.toString(),
  targetQuantity: 50,
  ...overrides,
})

describe('JobOrderService', () => {
  beforeEach(async () => {
    mockGetWorkCenterInfo.mockReset()
    mockGetWorkCenterInfo.mockResolvedValue({ type: 'physical', productivityMode: 'count_based' })
    await seed()
  })

  // ── CRUD ────────────────────────────────────────────────────────────────

  describe('create', () => {
    it('creates with valid data', async () => {
      const doc = await service.create(buildInput(), userId)

      expect(doc._id).toBeDefined()
      expect(doc.startTime).toBeNull()
      expect(doc.endTime).toBeNull()
      expect(doc.createdBy.toString()).toBe(userId)
    })

    it('rejects non-existent product', async () => {
      await expect(
        service.create(buildInput({ productId: new Types.ObjectId().toString() }), userId),
      ).rejects.toThrow('error.not_found')
    })

    it('rejects non-physical work center', async () => {
      mockGetWorkCenterInfo.mockResolvedValue({ type: 'virtual' })
      await expect(service.create(buildInput(), userId)).rejects.toThrow(
        'error.work_center_not_physical',
      )
    })

    it('rejects when no applicable standard exists', async () => {
      await ProductStandard.deleteMany({})
      await expect(service.create(buildInput(), userId)).rejects.toThrow(
        'error.job_order_no_standard',
      )
    })

    it('validates parent plan constraints', async () => {
      const plan = await ProductionPlan.create({
        code: 'PP-CONSTRAINT',
        productId: defaultProductId,
        targetQuantity: 30,
        createdBy: userId,
      })

      await expect(
        service.create(
          buildInput({ productionPlanId: plan._id.toString(), targetQuantity: 50 }),
          userId,
        ),
      ).rejects.toThrow('error.plan_target_exceeded')
    })

    it('rejects when productId does not match parent plan productId', async () => {
      const uom2 = await Uom.create({ code: `U2-${Date.now()}`, name: 'Box', symbol: 'bx' })
      const otherProduct = await Product.create({
        code: `P2-${Date.now()}`,
        name: 'Other Product',
        kind: 'finished',
        uomId: uom2._id,
      })
      const plan = await ProductionPlan.create({
        code: `PP-MISMATCH-${Date.now()}`,
        productId: otherProduct._id,
        targetQuantity: 100,
        createdBy: userId,
      })

      await expect(
        service.create(
          buildInput({ productionPlanId: plan._id.toString(), targetQuantity: 10 }),
          userId,
        ),
      ).rejects.toThrow('error.plan_product_mismatch')
    })
  })

  describe('update', () => {
    it('updates fields before start', async () => {
      const jo = await service.create(buildInput(), userId)
      const updated = await service.update(jo._id.toString(), { targetQuantity: 100 }, userId)

      expect(updated.targetQuantity).toBe(100)
    })

    it('blocks forbidden fields after start', async () => {
      const jo = await service.create(buildInput(), userId)
      await service.start(jo._id.toString(), { startTime: new Date('2026-03-01') }, userId)

      await expect(service.update(jo._id.toString(), { code: 'NEW-CODE' }, userId)).rejects.toThrow(
        'error.immutable_field',
      )
    })

    it('allows dueAt/description/props after start', async () => {
      const jo = await service.create(buildInput(), userId)
      await service.start(jo._id.toString(), { startTime: new Date('2026-03-01') }, userId)

      const updated = await service.update(
        jo._id.toString(),
        { description: 'Updated desc' },
        userId,
      )
      expect(updated.description).toBe('Updated desc')
    })

    it('rejects updating workCenterId to a non-physical work center pre-start', async () => {
      mockGetWorkCenterInfo.mockResolvedValueOnce({
        type: 'physical',
        productivityMode: 'count_based',
      })
      const jo = await service.create(buildInput(), userId)

      mockGetWorkCenterInfo.mockResolvedValueOnce({ type: 'virtual' })
      const newWcId = new Types.ObjectId().toString()

      await expect(
        service.update(jo._id.toString(), { workCenterId: newWcId }, userId),
      ).rejects.toThrow('error.work_center_not_physical')
    })

    it('rejects updating productId to a non-existent product pre-start', async () => {
      const jo = await service.create(buildInput(), userId)
      const fakeProductId = new Types.ObjectId().toString()

      await expect(
        service.update(jo._id.toString(), { productId: fakeProductId }, userId),
      ).rejects.toThrow('error.not_found')
    })
  })

  describe('remove', () => {
    it('deletes when not started', async () => {
      const jo = await service.create(buildInput(), userId)
      const deleted = await service.remove(jo._id.toString())

      expect(deleted._id.toString()).toBe(jo._id.toString())
      expect(await JobOrder.findById(jo._id)).toBeNull()
    })

    it('blocks delete after start', async () => {
      const jo = await service.create(buildInput(), userId)
      await service.start(jo._id.toString(), { startTime: new Date('2026-03-01') }, userId)

      await expect(service.remove(jo._id.toString())).rejects.toThrow(
        'error.job_order_started_no_delete',
      )
    })

    it('keeps a job order that another request starts while it is being deleted', async () => {
      const jo = await service.create(buildInput(), userId)
      const deleteJobOrder = JobOrder.findOneAndDelete.bind(JobOrder)
      const deleteSpy = vi.spyOn(JobOrder, 'findOneAndDelete').mockImplementationOnce((async (
        filter: Record<string, unknown>,
      ) => {
        // The start lands after remove's checks pass and before it deletes
        await service.start(jo._id.toString(), {}, userId)
        return deleteJobOrder(filter)
      }) as never)

      await expect(service.remove(jo._id.toString())).rejects.toThrow(
        'error.job_order_started_no_delete',
      )
      deleteSpy.mockRestore()
      expect(await JobOrder.findById(jo._id)).not.toBeNull()
    })

    it('answers the second of two simultaneous deletes with not found', async () => {
      const jo = await service.create(buildInput(), userId)

      const results = await Promise.allSettled([
        service.remove(jo._id.toString()),
        service.remove(jo._id.toString()),
      ])

      const rejected = results.filter(r => r.status === 'rejected')
      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
      expect(rejected).toHaveLength(1)
      expect(rejected[0].reason.message).toBe('error.not_found')
    })

    it('blocks delete when QuantityAdjustment records reference the job order', async () => {
      const jo = await service.create(buildInput(), userId)
      await QuantityAdjustment.create({
        jobOrderId: jo._id,
        workCenterId: workCenterId,
        productId: jo.productId,
        shiftId: new Types.ObjectId(),
        amount: 5,
        time: new Date(),
        createdBy: userId,
      })

      await expect(service.remove(jo._id.toString())).rejects.toThrow('error.referenced')
    })

    it('blocks delete when ScrapEntry records reference the job order', async () => {
      const jo = await service.create(buildInput(), userId)
      await ScrapEntry.create({
        jobOrderId: jo._id,
        workCenterId: workCenterId,
        productId: jo.productId,
        shiftId: new Types.ObjectId(),
        amount: 2,
        startTime: new Date('2026-03-01T09:00:00Z'),
        endTime: new Date('2026-03-01T10:00:00Z'),
        createdBy: userId,
      })

      await expect(service.remove(jo._id.toString())).rejects.toThrow('error.referenced')
    })
  })

  // ── Start Lifecycle ─────────────────────────────────────────────────────

  describe('start', () => {
    it('starts with default now', async () => {
      const jo = await service.create(buildInput(), userId)
      const before = new Date()
      const started = await service.start(jo._id.toString(), {}, userId)
      const after = new Date()

      expect(started.startTime).toBeDefined()
      expect(started.startTime!.getTime()).toBeGreaterThanOrEqual(before.getTime())
      expect(started.startTime!.getTime()).toBeLessThanOrEqual(after.getTime())
      expect(started.startedBy!.toString()).toBe(userId)
    })

    it('starts with backdated startTime', async () => {
      const jo = await service.create(buildInput(), userId)
      const pastDate = new Date('2026-03-01')
      const started = await service.start(jo._id.toString(), { startTime: pastDate }, userId)

      expect(started.startTime!.getTime()).toBe(pastDate.getTime())
    })

    it('rejects future startTime', async () => {
      const jo = await service.create(buildInput(), userId)
      const future = new Date(Date.now() + 86400000)

      await expect(service.start(jo._id.toString(), { startTime: future }, userId)).rejects.toThrow(
        'error.job_order_start_future',
      )
    })

    it('rejects already started', async () => {
      const jo = await service.create(buildInput(), userId)
      await service.start(jo._id.toString(), { startTime: new Date('2026-03-01') }, userId)

      await expect(service.start(jo._id.toString(), {}, userId)).rejects.toThrow(
        'error.job_order_already_started',
      )
    })

    it('rejects when another active job on same WC', async () => {
      const jo1 = await service.create(buildInput({ code: 'JO-ACTIVE-1' }), userId)
      const jo2 = await service.create(buildInput({ code: 'JO-ACTIVE-2' }), userId)

      await service.start(jo1._id.toString(), { startTime: new Date('2026-03-01') }, userId)

      await expect(
        service.start(jo2._id.toString(), { startTime: new Date('2026-03-02') }, userId),
      ).rejects.toThrow('error.job_order_active_exists')
    })

    it('lets only one of two simultaneous starts on the same WC through', async () => {
      const jo1 = await service.create(buildInput({ code: 'JO-RACE-1' }), userId)
      const jo2 = await service.create(buildInput({ code: 'JO-RACE-2' }), userId)

      const results = await Promise.allSettled([
        service.start(jo1._id.toString(), {}, userId),
        service.start(jo2._id.toString(), {}, userId),
      ])

      const rejected = results.filter(r => r.status === 'rejected')
      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
      expect(rejected).toHaveLength(1)
      expect(rejected[0].reason.message).toBe('error.job_order_active_exists')
      const running = await JobOrder.countDocuments({
        workCenterId,
        startTime: { $ne: null },
        endTime: null,
      })
      expect(running).toBe(1)
    })

    it('answers active exists when another start lands between its checks', async () => {
      const jo1 = await service.create(buildInput({ code: 'JO-RACE-1' }), userId)
      const jo2 = await service.create(buildInput({ code: 'JO-RACE-2' }), userId)
      const findJobOrder = JobOrder.findOne.bind(JobOrder)
      let landed = false
      const findSpy = vi.spyOn(JobOrder, 'findOne').mockImplementation(((
        filter: Record<string, unknown>,
      ) => {
        if (landed || filter.endTime !== null) return findJobOrder(filter)
        landed = true
        // jo2's start finds no running order, then jo1's start lands before jo2 reads again
        return findJobOrder(filter).then(async running => {
          await service.start(jo1._id.toString(), {}, userId)
          return running
        })
      }) as never)

      const outcome = await service.start(jo2._id.toString(), {}, userId).catch((err: Error) => err)
      findSpy.mockRestore()

      expect(landed).toBe(true)
      expect((outcome as Error).message).toBe('error.job_order_active_exists')
      const running = await JobOrder.find({ workCenterId, startTime: { $ne: null }, endTime: null })
      expect(running.map(jo => jo._id.toString())).toEqual([jo1._id.toString()])
    })

    it('starts a job order once when two starts for it arrive together', async () => {
      const jo = await service.create(buildInput(), userId)
      vi.mocked(emitJobOrderStarted).mockClear()

      const results = await Promise.allSettled([
        service.start(jo._id.toString(), { startTime: new Date('2026-03-01T06:00:00Z') }, userId),
        service.start(jo._id.toString(), { startTime: new Date('2026-03-01T07:00:00Z') }, userId),
      ])

      const fulfilled = results.filter(r => r.status === 'fulfilled')
      const rejected = results.filter(r => r.status === 'rejected')
      expect(fulfilled).toHaveLength(1)
      expect(rejected).toHaveLength(1)
      expect(rejected[0].reason.message).toBe('error.job_order_already_started')
      const stored = await JobOrder.findById(jo._id).lean()
      expect(stored?.startTime).toEqual(fulfilled[0].value.startTime)
      expect(emitJobOrderStarted).toHaveBeenCalledTimes(1)
    })

    it('rejects when no applicable standard', async () => {
      await ProductStandard.deleteMany({})
      // Re-create a standard with future validFrom
      await ProductStandard.create({
        productId: defaultProductId,
        workCenterId,
        validFrom: new Date('2099-01-01'),
        idealOutputPerMinute: 10,
        counterMultiplier: 2,
        createdBy: userId,
      })
      // Need a standard with validFrom <= now for create
      await ProductStandard.create({
        productId: defaultProductId,
        workCenterId,
        validFrom: new Date('2020-01-01'),
        idealOutputPerMinute: 10,
        counterMultiplier: 2,
        createdBy: userId,
      })

      const jo = await service.create(buildInput(), userId)
      // Now remove the old standard, only future one remains
      await ProductStandard.deleteMany({ validFrom: new Date('2020-01-01') })

      await expect(
        service.start(jo._id.toString(), { startTime: new Date('2025-06-01') }, userId),
      ).rejects.toThrow('error.job_order_no_standard')
    })

    it('rejects overlap with finished job', async () => {
      const jo1 = await service.create(buildInput({ code: 'JO-FIN-1' }), userId)
      await service.start(
        jo1._id.toString(),
        { startTime: new Date('2026-03-01T08:00:00Z') },
        userId,
      )
      await service.end(jo1._id.toString(), { endTime: new Date('2026-03-01T16:00:00Z') }, userId)

      const jo2 = await service.create(buildInput({ code: 'JO-OVERLAP' }), userId)

      await expect(
        service.start(jo2._id.toString(), { startTime: new Date('2026-03-01T12:00:00Z') }, userId),
      ).rejects.toThrow('error.job_order_overlap')
    })

    it('rejects start when work center not in visibleIds', async () => {
      const jo = await service.create(buildInput(), userId)
      const unrelatedWcId = new Types.ObjectId().toString()

      await expect(
        service.start(jo._id.toString(), { startTime: new Date('2026-03-01') }, userId, [
          unrelatedWcId,
        ]),
      ).rejects.toThrow('error.not_found')
    })

    it('allows start after finished job ends', async () => {
      const jo1 = await service.create(buildInput({ code: 'JO-DONE-1' }), userId)
      await service.start(
        jo1._id.toString(),
        { startTime: new Date('2026-03-01T08:00:00Z') },
        userId,
      )
      await service.end(jo1._id.toString(), { endTime: new Date('2026-03-01T16:00:00Z') }, userId)

      const jo2 = await service.create(buildInput({ code: 'JO-AFTER' }), userId)
      const started = await service.start(
        jo2._id.toString(),
        { startTime: new Date('2026-03-01T16:00:00Z') },
        userId,
      )

      expect(started.startTime).toBeDefined()
    })
  })

  // ── End Lifecycle ───────────────────────────────────────────────────────

  describe('end', () => {
    it('ends with default now', async () => {
      const jo = await service.create(buildInput(), userId)
      await service.start(jo._id.toString(), { startTime: new Date('2026-03-01') }, userId)

      const before = new Date()
      const ended = await service.end(jo._id.toString(), {}, userId)
      const after = new Date()

      expect(ended.endTime!.getTime()).toBeGreaterThanOrEqual(before.getTime())
      expect(ended.endTime!.getTime()).toBeLessThanOrEqual(after.getTime())
      expect(ended.endedBy!.toString()).toBe(userId)
    })

    it('rejects if not started', async () => {
      const jo = await service.create(buildInput(), userId)

      await expect(service.end(jo._id.toString(), {}, userId)).rejects.toThrow(
        'error.job_order_not_started',
      )
    })

    it('rejects if already ended', async () => {
      const jo = await service.create(buildInput(), userId)
      await service.start(jo._id.toString(), { startTime: new Date('2026-03-01') }, userId)
      await service.end(jo._id.toString(), { endTime: new Date('2026-03-02') }, userId)

      await expect(service.end(jo._id.toString(), {}, userId)).rejects.toThrow(
        'error.job_order_already_ended',
      )
    })

    it('ends a job order once when two ends for it arrive together', async () => {
      const jo = await service.create(buildInput(), userId)
      const startTime = new Date('2026-03-01T06:00:00Z')
      await service.start(jo._id.toString(), { startTime }, userId)
      vi.mocked(emitJobOrderEnded).mockClear()

      const results = await Promise.allSettled([
        service.end(jo._id.toString(), { endTime: new Date('2026-03-01T10:00:00Z') }, userId),
        service.end(jo._id.toString(), { endTime: new Date('2026-03-01T11:00:00Z') }, userId),
      ])

      const fulfilled = results.filter(r => r.status === 'fulfilled')
      const rejected = results.filter(r => r.status === 'rejected')
      expect(fulfilled).toHaveLength(1)
      expect(rejected).toHaveLength(1)
      expect(rejected[0].reason.message).toBe('error.job_order_already_ended')
      const stored = await JobOrder.findById(jo._id).lean()
      expect(stored?.endTime).toEqual(fulfilled[0].value.endTime)
      expect(emitJobOrderEnded).toHaveBeenCalledTimes(1)
    })

    it('announces the start and the end it was given, in the past', async () => {
      const jo = await service.create(buildInput(), userId)
      const startTime = new Date('2026-03-01T06:00:00Z')
      const endTime = new Date('2026-03-01T10:00:00Z')
      vi.mocked(emitJobOrderStarted).mockClear()
      vi.mocked(emitJobOrderEnded).mockClear()

      await service.start(jo._id.toString(), { startTime }, userId)
      await service.end(jo._id.toString(), { endTime }, userId)

      const ids = [jo._id.toString(), jo.workCenterId.toString()]
      expect(emitJobOrderStarted).toHaveBeenCalledWith(...ids, startTime)
      expect(emitJobOrderEnded).toHaveBeenCalledWith(...ids, endTime)
    })

    it('rejects endTime before startTime', async () => {
      const jo = await service.create(buildInput(), userId)
      await service.start(jo._id.toString(), { startTime: new Date('2026-03-10') }, userId)

      await expect(
        service.end(jo._id.toString(), { endTime: new Date('2026-03-05') }, userId),
      ).rejects.toThrow('error.job_order_end_before_start')
    })

    it('rejects future endTime', async () => {
      const jo = await service.create(buildInput(), userId)
      await service.start(jo._id.toString(), { startTime: new Date('2026-03-01') }, userId)

      const future = new Date(Date.now() + 86400000)
      await expect(service.end(jo._id.toString(), { endTime: future }, userId)).rejects.toThrow(
        'error.job_order_end_future',
      )
    })

    it('rejects end when work center not in visibleIds', async () => {
      const jo = await service.create(buildInput(), userId)
      await service.start(jo._id.toString(), { startTime: new Date('2026-03-01') }, userId)
      const unrelatedWcId = new Types.ObjectId().toString()

      await expect(
        service.end(jo._id.toString(), { endTime: new Date('2026-03-02') }, userId, [
          unrelatedWcId,
        ]),
      ).rejects.toThrow('error.not_found')
    })

    it('allows endTime equal to startTime (boundary: endTime >= startTime)', async () => {
      const startTime = new Date('2026-03-01T10:00:00Z')
      const jo = await service.create(buildInput(), userId)
      await service.start(jo._id.toString(), { startTime }, userId)

      const ended = await service.end(jo._id.toString(), { endTime: startTime }, userId)
      expect(ended.endTime!.getTime()).toBe(startTime.getTime())
    })

    it('rejects backdated endTime that would overlap another finished job on same work center', async () => {
      // Set up: a finished job on the same work center (inserted directly to bypass service)
      // JO_OTHER ran 09:00-11:00 on the same work center
      await JobOrder.create({
        code: `JO-OTHER-${Date.now()}`,
        productId: defaultProductId,
        workCenterId,
        targetQuantity: 10,
        startTime: new Date('2026-03-01T09:00:00Z'),
        endTime: new Date('2026-03-01T11:00:00Z'),
        startedBy: userId,
        endedBy: userId,
        createdBy: userId,
      })

      // JO_CURRENT started at 08:00 (before the other job — inserted directly)
      const joCurrent = await JobOrder.create({
        code: `JO-CURRENT-${Date.now()}`,
        productId: defaultProductId,
        workCenterId,
        targetQuantity: 10,
        startTime: new Date('2026-03-01T08:00:00Z'),
        startedBy: userId,
        createdBy: userId,
      })

      // Try to end joCurrent at 10:00, which overlaps the other job's [09:00-11:00] interval
      await expect(
        service.end(
          joCurrent._id.toString(),
          { endTime: new Date('2026-03-01T10:00:00Z') },
          userId,
        ),
      ).rejects.toThrow('error.job_order_overlap')
    })
  })

  // ── Advanced Filters ──────────────────────────────────────────────────

  describe('list', () => {
    it('filters by runtimeState pending', async () => {
      await service.create(buildInput({ code: 'JO-P1' }), userId)
      const jo2 = await service.create(buildInput({ code: 'JO-R1' }), userId)
      await service.start(jo2._id.toString(), { startTime: new Date('2026-03-01') }, userId)

      const result = await service.list({ page: 1, limit: 10, runtimeState: 'pending' })
      expect(result.data.length).toBe(1)
      expect(result.data[0].code).toBe('JO-P1')
    })

    it('filters by runtimeState running', async () => {
      await service.create(buildInput({ code: 'JO-P2' }), userId)
      const jo2 = await service.create(buildInput({ code: 'JO-R2' }), userId)
      await service.start(jo2._id.toString(), { startTime: new Date('2026-03-01') }, userId)

      const result = await service.list({ page: 1, limit: 10, runtimeState: 'running' })
      expect(result.data.length).toBe(1)
      expect(result.data[0].code).toBe('JO-R2')
    })

    it('filters by runtimeState finished', async () => {
      await service.create(buildInput({ code: 'JO-P3' }), userId)
      const jo2 = await service.create(buildInput({ code: 'JO-F1' }), userId)
      await service.start(jo2._id.toString(), { startTime: new Date('2026-03-01') }, userId)
      await service.end(jo2._id.toString(), { endTime: new Date('2026-03-02') }, userId)

      const result = await service.list({ page: 1, limit: 10, runtimeState: 'finished' })
      expect(result.data.length).toBe(1)
      expect(result.data[0].code).toBe('JO-F1')
    })

    it('filters by visibleIds', async () => {
      const wcId2 = new Types.ObjectId()
      await service.create(buildInput({ code: 'JO-V1' }), userId)

      await ProductStandard.create({
        productId: defaultProductId,
        workCenterId: wcId2,
        validFrom: new Date('2020-01-01'),
        idealOutputPerMinute: 10,
        counterMultiplier: 2,
        createdBy: userId,
      })
      await service.create(buildInput({ code: 'JO-V2', workCenterId: wcId2.toString() }), userId)

      const result = await service.list({ page: 1, limit: 10 }, [workCenterId.toString()])
      expect(result.data.length).toBe(1)
      expect(result.data[0].code).toBe('JO-V1')
    })

    it('keeps the list within visibleIds whatever work center filter the client sends', async () => {
      const hiddenWc = new Types.ObjectId()
      await ProductStandard.create({
        productId: defaultProductId,
        workCenterId: hiddenWc,
        validFrom: new Date('2020-01-01'),
        idealOutputPerMinute: 10,
        counterMultiplier: 2,
        createdBy: userId,
      })
      await service.create(
        buildInput({ code: 'JO-HIDDEN', workCenterId: hiddenWc.toString() }),
        userId,
      )
      const visibleIds = [workCenterId.toString()]

      const byId = await service.list(
        { page: 1, limit: 10, workCenterId: hiddenWc.toString() },
        visibleIds,
      )
      const byIds = await service.list(
        { page: 1, limit: 10, workCenterIds: hiddenWc.toString() },
        visibleIds,
      )

      expect(byId.data).toEqual([])
      expect(byIds.data).toEqual([])
    })

    it('searches codes by prefix and lists matches in code order, never descriptions', async () => {
      await service.create(buildInput({ code: 'JO-SRCH-1', description: 'Alpha batch' }), userId)
      await service.create(buildInput({ code: 'JO-SRCH-2', description: 'Beta batch' }), userId)

      const byPrefix = await service.list({ page: 1, limit: 10, search: 'jo-srch' })
      const inside = await service.list({ page: 1, limit: 10, search: 'SRCH-1' })
      const byDescription = await service.list({ page: 1, limit: 10, search: 'Alpha' })

      expect(byPrefix.data.map(jo => jo.code)).toEqual(['JO-SRCH-1', 'JO-SRCH-2'])
      expect(inside.data).toEqual([])
      expect(byDescription.data).toEqual([])
    })

    it('filters by workCenterIds (comma-separated multi-value)', async () => {
      const wcId2 = new Types.ObjectId()
      await ProductStandard.create({
        productId: defaultProductId,
        workCenterId: wcId2,
        validFrom: new Date('2020-01-01'),
        idealOutputPerMinute: 10,
        counterMultiplier: 2,
        createdBy: userId,
      })

      await service.create(buildInput({ code: 'JO-MWC-1' }), userId)
      await service.create(buildInput({ code: 'JO-MWC-2', workCenterId: wcId2.toString() }), userId)

      const unrelatedWcId = new Types.ObjectId().toString()
      const result = await service.list({
        page: 1,
        limit: 10,
        workCenterIds: `${workCenterId.toString()},${unrelatedWcId}`,
      })
      expect(result.data.every(d => d.workCenterId.toString() === workCenterId.toString())).toBe(
        true,
      )
      expect(result.data.length).toBe(1)
    })

    it('filters by productIds (comma-separated multi-value)', async () => {
      const uom2 = await Uom.create({ code: `U3-${Date.now()}`, name: 'Kg', symbol: 'kg' })
      const product2 = await Product.create({
        code: `P3-${Date.now()}`,
        name: 'Product 2',
        kind: 'semi_finished',
        uomId: uom2._id,
      })
      await ProductStandard.create({
        productId: product2._id,
        workCenterId,
        validFrom: new Date('2020-01-01'),
        idealOutputPerMinute: 5,
        counterMultiplier: 1,
        createdBy: userId,
      })

      await service.create(buildInput({ code: 'JO-MPID-1' }), userId)
      await service.create(
        buildInput({ code: 'JO-MPID-2', productId: product2._id.toString() }),
        userId,
      )

      const result = await service.list({
        page: 1,
        limit: 10,
        productIds: `${defaultProductId},${product2._id.toString()}`,
      })
      expect(result.data.length).toBe(2)
    })

    it('filters by activeFrom: returns jobs whose interval extends past activeFrom', async () => {
      // Direct DB inserts to test filter logic without triggering lifecycle constraints
      await JobOrder.create({
        code: 'JO-AF-RUN',
        productId: defaultProductId,
        workCenterId,
        targetQuantity: 10,
        startTime: new Date('2026-03-01T08:00:00Z'),
        startedBy: userId,
        createdBy: userId,
      })
      await JobOrder.create({
        code: 'JO-AF-OLD',
        productId: defaultProductId,
        workCenterId,
        targetQuantity: 10,
        startTime: new Date('2026-02-01T08:00:00Z'),
        endTime: new Date('2026-02-01T16:00:00Z'),
        startedBy: userId,
        endedBy: userId,
        createdBy: userId,
      })
      await JobOrder.create({
        code: 'JO-AF-PND',
        productId: defaultProductId,
        workCenterId,
        targetQuantity: 10,
        createdBy: userId,
      })

      const activeFrom = new Date('2026-03-01T00:00:00Z')
      const result = await service.list({ page: 1, limit: 10, activeFrom })

      const codes = result.data.map(d => d.code)
      expect(codes).toContain('JO-AF-RUN')
      expect(codes).not.toContain('JO-AF-OLD')
      expect(codes).not.toContain('JO-AF-PND')
    })

    it('filters by activeTo: returns jobs that started before activeTo', async () => {
      await JobOrder.create({
        code: 'JO-AT-1',
        productId: defaultProductId,
        workCenterId,
        targetQuantity: 10,
        startTime: new Date('2026-02-01T08:00:00Z'),
        endTime: new Date('2026-02-01T16:00:00Z'),
        startedBy: userId,
        endedBy: userId,
        createdBy: userId,
      })
      await JobOrder.create({
        code: 'JO-AT-2',
        productId: defaultProductId,
        workCenterId,
        targetQuantity: 10,
        startTime: new Date('2026-03-10T08:00:00Z'),
        startedBy: userId,
        createdBy: userId,
      })

      const activeTo = new Date('2026-03-01T00:00:00Z')
      const result = await service.list({ page: 1, limit: 10, activeTo })

      const codes = result.data.map(d => d.code)
      expect(codes).toContain('JO-AT-1')
      expect(codes).not.toContain('JO-AT-2')
    })

    it('filters by activeFrom+activeTo together: returns jobs whose interval intersects the window', async () => {
      // JO spans [Mar 1, Mar 5] — intersects [Mar 3, Mar 10] window
      await JobOrder.create({
        code: 'JO-WIN-1',
        productId: defaultProductId,
        workCenterId,
        targetQuantity: 10,
        startTime: new Date('2026-03-01T08:00:00Z'),
        endTime: new Date('2026-03-05T16:00:00Z'),
        startedBy: userId,
        endedBy: userId,
        createdBy: userId,
      })
      // JO spans [Mar 7, Mar 8] — within window
      await JobOrder.create({
        code: 'JO-WIN-2',
        productId: defaultProductId,
        workCenterId,
        targetQuantity: 10,
        startTime: new Date('2026-03-07T08:00:00Z'),
        endTime: new Date('2026-03-08T16:00:00Z'),
        startedBy: userId,
        endedBy: userId,
        createdBy: userId,
      })
      // JO spans [Feb 1, Feb 2] — entirely before window
      await JobOrder.create({
        code: 'JO-WIN-3',
        productId: defaultProductId,
        workCenterId,
        targetQuantity: 10,
        startTime: new Date('2026-02-01T08:00:00Z'),
        endTime: new Date('2026-02-02T16:00:00Z'),
        startedBy: userId,
        endedBy: userId,
        createdBy: userId,
      })

      const result = await service.list({
        page: 1,
        limit: 10,
        activeFrom: new Date('2026-03-03T00:00:00Z'),
        activeTo: new Date('2026-03-10T00:00:00Z'),
      })

      const codes = result.data.map(d => d.code)
      expect(codes).toContain('JO-WIN-1')
      expect(codes).toContain('JO-WIN-2')
      expect(codes).not.toContain('JO-WIN-3')
    })
  })

  // ── Emit verification ────────────────────────────────────────────────

  describe('JobOrderEmit.updateWithPreviousWorkCenterId', () => {
    it('passes previousWorkCenterId when workCenterId changes', async () => {
      const newWcId = new Types.ObjectId()
      await ProductStandard.create({
        productId: defaultProductId,
        workCenterId: newWcId,
        validFrom: new Date('2020-01-01'),
        idealOutputPerMinute: 10,
        counterMultiplier: 2,
        createdBy: userId,
      })
      mockGetWorkCenterInfo.mockResolvedValueOnce({
        type: 'physical',
        productivityMode: 'count_based',
      })
      const jo = await service.create(buildInput(), userId)
      vi.mocked(emitJobOrderUpdated).mockClear()

      mockGetWorkCenterInfo.mockResolvedValueOnce({
        type: 'physical',
        productivityMode: 'count_based',
      })
      await service.update(jo._id.toString(), { workCenterId: newWcId.toString() }, userId)

      expect(emitJobOrderUpdated).toHaveBeenCalledWith(
        jo._id.toString(),
        newWcId.toString(),
        workCenterId.toString(),
      )
    })

    it('passes undefined previousWorkCenterId when update omits workCenterId', async () => {
      const jo = await service.create(buildInput(), userId)
      vi.mocked(emitJobOrderUpdated).mockClear()

      await service.update(jo._id.toString(), { description: 'new desc' }, userId)

      expect(emitJobOrderUpdated).toHaveBeenCalledWith(
        jo._id.toString(),
        workCenterId.toString(),
        undefined,
      )
    })

    it('only sets previousWorkCenterId when data.workCenterId is truthy AND differs', async () => {
      const newWcId = new Types.ObjectId()
      await ProductStandard.create({
        productId: defaultProductId,
        workCenterId: newWcId,
        validFrom: new Date('2020-01-01'),
        idealOutputPerMinute: 10,
        counterMultiplier: 2,
        createdBy: userId,
      })
      mockGetWorkCenterInfo.mockResolvedValueOnce({
        type: 'physical',
        productivityMode: 'count_based',
      })
      const jo = await service.create(buildInput(), userId)
      vi.mocked(emitJobOrderUpdated).mockClear()

      mockGetWorkCenterInfo.mockResolvedValueOnce({
        type: 'physical',
        productivityMode: 'count_based',
      })
      await service.update(jo._id.toString(), { workCenterId: newWcId.toString() }, userId)

      const args = vi.mocked(emitJobOrderUpdated).mock.calls[0]
      expect(args[2]).toBe(workCenterId.toString())
    })

    it('uses string-based comparison for workCenterId change detection', async () => {
      const jo = await service.create(buildInput(), userId)
      vi.mocked(emitJobOrderUpdated).mockClear()

      // Same value as string → no previousWorkCenterId
      await service.update(jo._id.toString(), { workCenterId: workCenterId.toString() }, userId)

      const args = vi.mocked(emitJobOrderUpdated).mock.calls[0]
      expect(args[2]).toBeUndefined()
    })

    it('still includes current workCenterId in emit even when PATCH omits workCenterId', async () => {
      const jo = await service.create(buildInput(), userId)
      vi.mocked(emitJobOrderUpdated).mockClear()

      await service.update(jo._id.toString(), { targetQuantity: 200 }, userId)

      const args = vi.mocked(emitJobOrderUpdated).mock.calls[0]
      expect(args[1]).toBe(workCenterId.toString())
    })

    it('passes undefined previousWorkCenterId when same workCenterId is sent', async () => {
      const jo = await service.create(buildInput(), userId)
      vi.mocked(emitJobOrderUpdated).mockClear()

      await service.update(jo._id.toString(), { workCenterId: workCenterId.toString() }, userId)

      expect(emitJobOrderUpdated).toHaveBeenCalledWith(
        jo._id.toString(),
        workCenterId.toString(),
        undefined,
      )
    })

    it('passes undefined previousWorkCenterId when workCenterId is undefined in payload', async () => {
      const jo = await service.create(buildInput(), userId)
      vi.mocked(emitJobOrderUpdated).mockClear()

      await service.update(jo._id.toString(), { description: 'test' }, userId)

      const args = vi.mocked(emitJobOrderUpdated).mock.calls[0]
      expect(args[2]).toBeUndefined()
    })

    it('passes old workCenterId as previousWorkCenterId when new valid ObjectId string is sent', async () => {
      const newWcId = new Types.ObjectId()
      await ProductStandard.create({
        productId: defaultProductId,
        workCenterId: newWcId,
        validFrom: new Date('2020-01-01'),
        idealOutputPerMinute: 10,
        counterMultiplier: 2,
        createdBy: userId,
      })
      mockGetWorkCenterInfo.mockResolvedValueOnce({
        type: 'physical',
        productivityMode: 'count_based',
      })
      const jo = await service.create(buildInput(), userId)
      vi.mocked(emitJobOrderUpdated).mockClear()

      mockGetWorkCenterInfo.mockResolvedValueOnce({
        type: 'physical',
        productivityMode: 'count_based',
      })
      await service.update(jo._id.toString(), { workCenterId: newWcId.toString() }, userId)

      const args = vi.mocked(emitJobOrderUpdated).mock.calls[0]
      expect(args[2]).toBe(workCenterId.toString())
    })
  })
})

// Lists page newest first. At scale only an index in that order keeps a page cheap: it reads about
// as many keys as the page holds and sorts nothing in memory, however long the history.
describe('JobOrderService list indexes', () => {
  // 12 work centers with 100 job orders each, oldest first; the oldest `running` of each work
  // center are still running, the rest have ended
  async function seedHistory(running = 0) {
    await JobOrder.createIndexes()
    const workCenters = Array.from({ length: 12 }, () => new Types.ObjectId())
    await JobOrder.collection.insertMany(
      workCenters.flatMap((workCenterId, w) =>
        Array.from({ length: 100 }, (_, i) => ({
          code: `JO-${w}-${String(i).padStart(3, '0')}`,
          productId: new Types.ObjectId(),
          workCenterId,
          targetQuantity: 10,
          startTime: new Date('2026-01-01T06:00:00Z'),
          endTime: i < running ? null : new Date('2026-01-01T14:00:00Z'),
          createdBy: new Types.ObjectId(),
          createdAt: new Date(Date.UTC(2026, 0, 1, 0, w * 100 + i)),
        })),
      ),
    )
    return workCenters
  }

  it("pages the job orders of the caller's work centers from an index, newest first", async () => {
    const workCenters = await seedHistory()
    const visible = workCenters.slice(0, 3).map(String)

    const { result, operations } = await profileOperations(JobOrder.collection.collectionName, () =>
      service.list({ page: 1, limit: 20 }, visible),
    )

    expect(result.data[0].code).toBe('JO-2-099')
    const find = operations.find(op => op.op === 'query')
    expect(find?.planSummary).toContain('IXSCAN { workCenterId: 1, createdAt: -1, _id: -1 }')
    expect(find?.hasSortStage).toBeFalsy()
    expect(find?.keysExamined).toBeLessThanOrEqual(3 * 21)
  })

  // Running job orders are a handful among years of ended ones
  it('pages running job orders from an index of the open ones', async () => {
    // A work center runs one job order at a time
    const workCenters = await seedHistory(1)
    const visible = workCenters.slice(0, 3).map(String)

    const { result, operations } = await profileOperations(JobOrder.collection.collectionName, () =>
      service.list({ page: 1, limit: 20, runtimeState: 'running' }, visible),
    )

    expect(result.data).toHaveLength(3)
    const find = operations.find(op => op.op === 'query')
    expect(find?.hasSortStage).toBeFalsy()
    expect(find?.keysExamined).toBeLessThanOrEqual(3 * 2)
  })

  it('pages every job order from the creation index and counts them without reading them', async () => {
    await seedHistory()

    const { result, operations } = await profileOperations(JobOrder.collection.collectionName, () =>
      service.list({ page: 1, limit: 20 }),
    )

    expect(result.pagination.total).toBe(1200)
    const find = operations.find(op => op.op === 'query')
    expect(find?.planSummary).toBe('IXSCAN { createdAt: -1, _id: -1 }')
    expect(find?.keysExamined).toBeLessThanOrEqual(21)
    // countDocuments counts with an aggregation that reads every matching document
    expect(operations.some(op => op.command?.aggregate)).toBe(false)
  })
})
