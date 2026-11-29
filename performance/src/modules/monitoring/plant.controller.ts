import type { Request, Response } from 'express'
import { logger } from '../../lib/logger.js'
import { withRequestMetrics } from '../../lib/request-metrics.js'
import { readPlant } from './plant.service.js'

export const getPlant = async (req: Request, res: Response) => {
  const started = performance.now()
  const { result, metrics } = await withRequestMetrics(() => readPlant())
  logger.info('Monitoring plant read', {
    event: 'monitoring.read',
    endpoint: 'plant',
    workCenters: result.workCenters,
    durationMs: Math.round(performance.now() - started),
    ...metrics,
  })
  const { answer } = result
  res.json({
    data: {
      ...answer,
      errors: answer.errors.map(e => ({ ...e, message: req.t(e.code) })),
    },
    meta: { serverTime: result.serverTime.toISOString() },
  })
}
