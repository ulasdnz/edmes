import { z } from 'zod'
import { objectIdSchema } from '../../utils/validators.js'

export const workCenterIdsSchema = z
  .array(objectIdSchema)
  .min(1)
  .max(200)
  .refine(ids => new Set(ids).size === ids.length, {
    message: 'error.duplicate_work_center_id',
  })

export const workCentersBatchSchema = z.object({ ids: workCenterIdsSchema }).strict()

export type WorkCentersBatchInput = z.infer<typeof workCentersBatchSchema>
