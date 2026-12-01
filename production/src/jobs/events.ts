import { getTraceId } from '@mes/core'
import { publishEvent } from '@mes/events'
import { logger } from '../lib/logger.js'
import { streamClient } from '../lib/redis.js'
import { type Affected, affectedOf } from '../utils/affected.js'

const STREAM = 'events.production'

async function emit(type: string, data: Record<string, unknown>): Promise<void> {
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

// ── Uom events ──────────────────────────────────────────────────────────────

export const emitUomCreated = (uomId: string) => emit('uom.created', { uomId })
// symbolChanged: the chart's series are grouped by unit symbol
export const emitUomUpdated = (uomId: string, symbolChanged: boolean) =>
  emit('uom.updated', { uomId, symbolChanged })
export const emitUomDeleted = (uomId: string) => emit('uom.deleted', { uomId })

// ── ProductCategory events ──────────────────────────────────────────────────

export const emitProductCategoryCreated = (categoryId: string) =>
  emit('product_category.created', { categoryId })
export const emitProductCategoryUpdated = (categoryId: string) =>
  emit('product_category.updated', { categoryId })
export const emitProductCategoryDeleted = (categoryId: string) =>
  emit('product_category.deleted', { categoryId })

// ── Product events ──────────────────────────────────────────────────────────

export const emitProductCreated = (productId: string) => emit('product.created', { productId })
// uomChanged: the chart's series are grouped by the product's unit
export const emitProductUpdated = (productId: string, uomChanged: boolean) =>
  emit('product.updated', { productId, uomChanged })
export const emitProductDeleted = (productId: string) => emit('product.deleted', { productId })

// ── ProductStandard events ──────────────────────────────────────────────────

// affected: the standard's validity, from its validFrom to the next standard's, or open. A deleted
// standard's event carries what it covered when it was deleted.
type StandardRef = { standardId: string; workCenterId: string; productId: string }
export const emitProductStandardCreated = (standard: StandardRef, affected: Affected) =>
  emit('product_standard.created', { ...standard, affected })
export const emitProductStandardUpdated = (standard: StandardRef, affected: Affected) =>
  emit('product_standard.updated', { ...standard, affected })
export const emitProductStandardDeleted = (standard: StandardRef, affected: Affected) =>
  emit('product_standard.deleted', { ...standard, affected })

// ── ProductionPlan events ───────────────────────────────────────────────────

export const emitProductionPlanCreated = (planId: string) =>
  emit('production_plan.created', { planId })
export const emitProductionPlanUpdated = (planId: string) =>
  emit('production_plan.updated', { planId })
export const emitProductionPlanDeleted = (planId: string) =>
  emit('production_plan.deleted', { planId })

// ── JobOrder events ─────────────────────────────────────────────────────────

export const emitJobOrderCreated = (jobOrderId: string, workCenterId: string) =>
  emit('job_order.created', { jobOrderId, workCenterId })
export const emitJobOrderUpdated = (
  jobOrderId: string,
  workCenterId: string,
  previousWorkCenterId?: string,
) => emit('job_order.updated', { jobOrderId, workCenterId, previousWorkCenterId })
// affected: from the start or end given, possibly in the past, to now (open)
export const emitJobOrderStarted = (jobOrderId: string, workCenterId: string, startTime: Date) =>
  emit('job_order.started', {
    jobOrderId,
    workCenterId,
    affected: affectedOf({ from: startTime, to: null }),
  })
export const emitJobOrderEnded = (jobOrderId: string, workCenterId: string, endTime: Date) =>
  emit('job_order.ended', {
    jobOrderId,
    workCenterId,
    affected: affectedOf({ from: endTime, to: null }),
  })
export const emitJobOrderDeleted = (jobOrderId: string, workCenterId: string) =>
  emit('job_order.deleted', { jobOrderId, workCenterId })

// ── QuantityAdjustment events ───────────────────────────────────────────────

// affected: from the earlier to the later of the adjustment's time before and after the write
export const emitQuantityAdjustmentCreated = (
  adjustmentId: string,
  jobOrderId: string,
  workCenterId: string,
  affected: Affected,
) => emit('quantity_adjustment.created', { adjustmentId, jobOrderId, workCenterId, affected })
export const emitQuantityAdjustmentUpdated = (
  adjustmentId: string,
  jobOrderId: string,
  workCenterId: string,
  affected: Affected,
) => emit('quantity_adjustment.updated', { adjustmentId, jobOrderId, workCenterId, affected })
export const emitQuantityAdjustmentDeleted = (
  adjustmentId: string,
  jobOrderId: string,
  workCenterId: string,
  affected: Affected,
) => emit('quantity_adjustment.deleted', { adjustmentId, jobOrderId, workCenterId, affected })

// ── ScrapEntry events ───────────────────────────────────────────────────────

// affected: the entry's span before and after the write, together
export const emitScrapEntryCreated = (
  scrapEntryId: string,
  jobOrderId: string,
  workCenterId: string,
  affected: Affected,
) => emit('scrap_entry.created', { scrapEntryId, jobOrderId, workCenterId, affected })
export const emitScrapEntryUpdated = (
  scrapEntryId: string,
  jobOrderId: string,
  workCenterId: string,
  affected: Affected,
) => emit('scrap_entry.updated', { scrapEntryId, jobOrderId, workCenterId, affected })
export const emitScrapEntryDeleted = (
  scrapEntryId: string,
  jobOrderId: string,
  workCenterId: string,
  affected: Affected,
) => emit('scrap_entry.deleted', { scrapEntryId, jobOrderId, workCenterId, affected })
