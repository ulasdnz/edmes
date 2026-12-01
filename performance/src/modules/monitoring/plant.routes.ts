import { requirePermission } from '@mes/auth'
import { Router } from 'express'
import * as controller from './plant.controller.js'

const router = Router()

// Plant figures: every active physical work center, whatever the caller's own work centers
router.get('/monitoring/plant', requirePermission('readPlantMetrics'), controller.getPlant)

export default router
