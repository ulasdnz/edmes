import { Router } from 'express'
import { validateQuery } from '../../core/middleware/validate.js'
import * as controller from './work-centers.controller.js'
import { monitoringWorkCentersQuerySchema } from './work-centers.validators.js'

const router = Router()

// Each section checks its own permissions, so the route itself needs none
router.get(
  '/monitoring/work-centers',
  validateQuery(monitoringWorkCentersQuerySchema),
  controller.getWorkCenters,
)

export default router
