import type { Request, Response } from 'express'
import { logger } from '../../lib/logger.js'
import { withRequestMetrics } from '../../lib/request-metrics.js'
import { getSeries } from './oee.series.js'
import { calculate } from './oee.service.js'
import type { OeeQuery, OeeSeriesQuery } from './oee.validators.js'

// The authenticated caller and the work centers it may see
const callerOf = (req: Request) => ({
  userId: req.user!.id,
  workCenterIds: req.user!.workCenterIds,
})

export const getOee = async (req: Request, res: Response) => {
  const { workCenterId, range, from, to } = req.query as unknown as OeeQuery
  const started = performance.now()
  const caller = callerOf(req)
  const { result, metrics } = await withRequestMetrics(() =>
    calculate(
      range
        ? { workCenterId, range, ...caller }
        : { workCenterId, from: from as Date, to: to as Date, ...caller },
    ),
  )
  logger.info('OEE read', {
    event: 'oee.read',
    workCenterId,
    durationMs: Math.round(performance.now() - started),
    ...metrics,
  })
  res.json({ data: result })
}

export const getOeeSeries = async (req: Request, res: Response) => {
  const { workCenterId, range } = req.query as unknown as OeeSeriesQuery
  const started = performance.now()
  const { result, metrics } = await withRequestMetrics(() =>
    getSeries({ workCenterId, range, ...callerOf(req) }),
  )
  logger.info('OEE series read', {
    event: 'oee.series.read',
    workCenterId,
    range,
    durationMs: Math.round(performance.now() - started),
    ...metrics,
  })
  res.json({ data: result })
}
