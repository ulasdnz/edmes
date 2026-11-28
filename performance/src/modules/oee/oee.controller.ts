import type { Request, Response } from 'express'
import { logger } from '../../lib/logger.js'
import { withRequestMetrics } from '../../lib/request-metrics.js'
import { calculate } from './oee.service.js'
import type { OeeQuery } from './oee.validators.js'

export const getOee = async (req: Request, res: Response) => {
  const { workCenterId, from, to } = req.query as unknown as OeeQuery
  const started = performance.now()
  const { result, metrics } = await withRequestMetrics(() =>
    calculate({
      workCenterId,
      from,
      to,
      userId: req.user!.id,
      workCenterIds: req.user!.workCenterIds,
    }),
  )
  logger.info('OEE read', {
    event: 'oee.read',
    workCenterId,
    durationMs: Math.round(performance.now() - started),
    ...metrics,
  })
  res.json({ data: result })
}
