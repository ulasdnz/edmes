import type { Request, Response } from 'express'
import { Router } from 'express'
import { validateBody } from '../../core/middleware/validate.js'
import { getSummariesBatch } from './summaries-batch.service.js'
import { type SummariesBatchBody, summariesBatchSchema } from './summaries-batch.validators.js'

const router = Router()

router.post(
  '/historian/summaries:batch',
  validateBody(summariesBatchSchema),
  async (req: Request, res: Response) => {
    const { items } = req.body as SummariesBatchBody
    res.json({ data: await getSummariesBatch(items) })
  },
)

export default router
