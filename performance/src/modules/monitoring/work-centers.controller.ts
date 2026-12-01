import type { AuthUser } from '@mes/auth'
import type { Request, Response } from 'express'
import { logger } from '../../lib/logger.js'
import { withRequestMetrics } from '../../lib/request-metrics.js'
import { readWorkCenters } from './work-centers.service.js'
import {
  DEFAULT_SECTIONS,
  type MonitoringWorkCentersQuery,
  SECTIONS,
} from './work-centers.validators.js'

export const getWorkCenters = async (req: Request, res: Response) => {
  const { workCenterIds, include = DEFAULT_SECTIONS } =
    req.query as unknown as MonitoringWorkCentersQuery
  const sections = SECTIONS.filter(s => include.includes(s))
  const started = performance.now()
  const { result, metrics } = await withRequestMetrics(() =>
    readWorkCenters({ user: req.user as AuthUser, workCenterIds, include: sections }),
  )
  logger.info('Monitoring work centers read', {
    event: 'monitoring.read',
    endpoint: 'work-centers',
    include: sections,
    workCenters: result.data.length,
    durationMs: Math.round(performance.now() - started),
    ...metrics,
  })
  res.json({
    data: result.data.map(row => ({
      ...row,
      errors: row.errors.map(e => ({ ...e, message: req.t(e.code) })),
    })),
    meta: result.meta,
  })
}
