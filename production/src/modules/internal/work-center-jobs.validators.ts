import { z } from 'zod'
import { objectIdSchema } from '../../utils/validators.js'

export const workCenterJobsBatchSchema = z
  .object({
    workCenterIds: z
      .array(objectIdSchema)
      .min(1)
      .max(200)
      .refine(ids => new Set(ids).size === ids.length, {
        message: 'error.duplicate_work_center_id',
      }),
  })
  .strict()

export type WorkCenterJobsBatchInput = z.infer<typeof workCenterJobsBatchSchema>
