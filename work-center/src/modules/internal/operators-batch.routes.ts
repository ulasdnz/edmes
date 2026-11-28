import type { Request, Response } from 'express'
import { Router } from 'express'
import { validateBody } from '../../core/middleware/validate.js'
import { findActiveOperators } from './operators-batch.service.js'
import {
  type ActiveOperatorsBatchInput,
  activeOperatorsBatchSchema,
} from './operators-batch.validators.js'

const router = Router()

router.post(
  '/operators/active:batch',
  validateBody(activeOperatorsBatchSchema),
  async (req: Request<unknown, unknown, ActiveOperatorsBatchInput>, res: Response) => {
    res.json({ data: await findActiveOperators(req.body.workCenterIds) })
  },
)

export default router
