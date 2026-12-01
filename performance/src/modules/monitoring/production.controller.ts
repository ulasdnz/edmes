import type { Request, Response } from 'express'
import { logger } from '../../lib/logger.js'
import { withRequestMetrics } from '../../lib/request-metrics.js'
import { type ProductionAnswer, readProduction } from './production.service.js'
import type { MonitoringProductionQuery } from './production.validators.js'

// A 503 is a monitoring request too: its monitoring.read line is written before it is answered
export const getProduction = async (req: Request, res: Response) => {
  const { range } = req.query as unknown as MonitoringProductionQuery
  const started = performance.now()
  const { result, metrics } = await withRequestMetrics(async () => {
    try {
      return { ok: true as const, ...(await readProduction(range)) }
    } catch (error) {
      return { ok: false as const, error }
    }
  })
  logger.info('Monitoring production read', {
    event: 'monitoring.read',
    endpoint: 'production',
    range,
    workCenters: result.ok ? result.workCenters : null,
    failed: !result.ok,
    durationMs: Math.round(performance.now() - started),
    ...metrics,
  })
  if (!result.ok) throw result.error
  const answer: ProductionAnswer = result.answer
  res.json({
    data: { ...answer, errors: answer.errors.map(e => ({ ...e, message: req.t(e.code) })) },
  })
}
