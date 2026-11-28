import type { Request, Response } from 'express'
import { Router } from 'express'
import { validateBody } from '../../core/middleware/validate.js'
import { findShiftOccurrences, findShifts } from './shifts-batch.service.js'
import {
  type ShiftOccurrencesBatchInput,
  type ShiftsBatchInput,
  shiftOccurrencesBatchSchema,
  shiftsBatchSchema,
} from './shifts-batch.validators.js'

const router = Router()

router.post(
  '/work-centers/shifts:batch',
  validateBody(shiftsBatchSchema),
  async (req: Request<unknown, unknown, ShiftsBatchInput>, res: Response) => {
    res.json({ data: await findShifts(req.body.workCenterIds, req.body.at) })
  },
)

router.post(
  '/work-centers/shift-occurrences:batch',
  validateBody(shiftOccurrencesBatchSchema),
  async (req: Request<unknown, unknown, ShiftOccurrencesBatchInput>, res: Response) => {
    const { workCenterIds, from, to } = req.body
    res.json({ data: await findShiftOccurrences(workCenterIds, from, to) })
  },
)

export default router
