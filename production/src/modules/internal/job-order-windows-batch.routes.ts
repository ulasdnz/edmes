import type { Request, Response } from 'express'
import { Router } from 'express'
import { validateBody } from '../../core/middleware/validate.js'
import { findJobOrderWindowsBatch } from './job-order-windows.service.js'
import {
  type JobOrderWindowsBatchInput,
  jobOrderWindowsBatchSchema,
} from './job-order-windows.validators.js'

const router = Router()

router.post(
  '/job-order-windows:batch',
  validateBody(jobOrderWindowsBatchSchema),
  async (req: Request<unknown, unknown, JobOrderWindowsBatchInput>, res: Response) => {
    const result = await findJobOrderWindowsBatch(req.body)
    res.json({ data: result })
  },
)

export default router
