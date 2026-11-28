import { requirePermission } from '@mes/auth'
import { Router } from 'express'
import { validateQuery } from '../../core/middleware/validate.js'
import * as controller from './oee.controller.js'
import { oeeQuerySchema, oeeSeriesQuerySchema } from './oee.validators.js'

const router = Router()

router.get('/oee', requirePermission('readOee'), validateQuery(oeeQuerySchema), controller.getOee)
router.get(
  '/oee/series',
  requirePermission('readOee'),
  validateQuery(oeeSeriesQuerySchema),
  controller.getOeeSeries,
)

export default router
