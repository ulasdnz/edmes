import { utcDateSchema } from '@mes/core'
import { z } from 'zod'
import { objectIdSchema } from '../../utils/validators.js'

// Exactly one form: a named range, or from and to
export const oeeQuerySchema = z
  .object({
    workCenterId: objectIdSchema,
    range: z.enum(['currentShift', 'previousShift', 'today', 'yesterday']).optional(),
    from: utcDateSchema.optional(),
    to: utcDateSchema.optional(),
  })
  .refine(
    v =>
      v.range === undefined
        ? v.from !== undefined && v.to !== undefined
        : v.from === undefined && v.to === undefined,
    { message: 'error.invalid_range', path: ['range'] },
  )
  .refine(v => v.from === undefined || v.to === undefined || v.to > v.from, {
    message: 'error.invalid_range',
    path: ['to'],
  })

export type OeeQuery = z.infer<typeof oeeQuerySchema>

export const oeeSeriesQuerySchema = z.object({
  workCenterId: objectIdSchema,
  range: z.enum(['currentShift', 'today', 'yesterday']),
})

export type OeeSeriesQuery = z.infer<typeof oeeSeriesQuerySchema>
