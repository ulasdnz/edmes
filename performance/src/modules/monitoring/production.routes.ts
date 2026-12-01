import { requirePermission } from '@mes/auth'
import { Router } from 'express'
import { validateQuery } from '../../core/middleware/validate.js'
import * as controller from './production.controller.js'
import { monitoringProductionQuerySchema } from './production.validators.js'

const router = Router()

// A plant figure: every active physical work center, whatever the caller's own work centers
router.get(
  '/monitoring/production',
  requirePermission('readPlantMetrics'),
  validateQuery(monitoringProductionQuerySchema),
  controller.getProduction,
)

export default router
