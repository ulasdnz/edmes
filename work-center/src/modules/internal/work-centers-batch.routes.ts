import type { Request, Response } from 'express'
import { Router } from 'express'
import { validateBody } from '../../core/middleware/validate.js'
import { findActivePhysicalIds, findWorkCenterSnapshots } from './work-centers-batch.service.js'
import {
  type WorkCentersBatchInput,
  workCentersBatchSchema,
} from './work-centers-batch.validators.js'

const router = Router()

router.post(
  '/work-centers:batch',
  validateBody(workCentersBatchSchema),
  async (req: Request<unknown, unknown, WorkCentersBatchInput>, res: Response) => {
    res.json({ data: await findWorkCenterSnapshots(req.body.ids) })
  },
)

router.get('/work-centers/active-physical', async (_req: Request, res: Response) => {
  res.json({ data: await findActivePhysicalIds() })
})

export default router
