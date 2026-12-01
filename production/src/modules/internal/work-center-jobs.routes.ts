import type { Request, Response } from 'express'
import { Router } from 'express'
import { validateBody } from '../../core/middleware/validate.js'
import { findWorkCenterJobs } from './work-center-jobs.service.js'
import {
  type WorkCenterJobsBatchInput,
  workCenterJobsBatchSchema,
} from './work-center-jobs.validators.js'

const router = Router()

router.post(
  '/work-center-jobs:batch',
  validateBody(workCenterJobsBatchSchema),
  async (req: Request<unknown, unknown, WorkCenterJobsBatchInput>, res: Response) => {
    const result = await findWorkCenterJobs(req.body)
    res.json({ data: result })
  },
)

export default router
