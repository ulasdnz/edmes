import { utcDateSchema } from '@mes/core'
import { z } from 'zod'
import { objectIdSchema } from '../../utils/validators.js'

export const jobOrderWindowsQuerySchema = z
  .object({
    workCenterId: objectIdSchema,
    from: utcDateSchema,
    to: utcDateSchema,
  })
  .strict()
  .refine(v => v.to > v.from, { message: 'error.invalid_range', path: ['to'] })

export type JobOrderWindowsQuery = z.infer<typeof jobOrderWindowsQuerySchema>

export const jobOrderWindowsBatchSchema = z
  .object({
    items: z
      .array(
        z
          .object({ workCenterId: objectIdSchema, from: utcDateSchema, to: utcDateSchema })
          .strict()
          .refine(v => !(v.from instanceof Date) || !(v.to instanceof Date) || v.to > v.from, {
            message: 'error.invalid_range',
            path: ['to'],
          }),
      )
      .min(1)
      .max(200)
      .refine(items => new Set(items.map(i => i.workCenterId)).size === items.length, {
        message: 'error.duplicate_work_center_id',
      }),
  })
  .strict()

export type JobOrderWindowsBatchInput = z.infer<typeof jobOrderWindowsBatchSchema>
