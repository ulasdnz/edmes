import { utcDateSchema } from '@mes/core'
import { z } from 'zod'
import { workCenterIdsSchema } from './work-centers-batch.validators.js'

export const shiftsBatchSchema = z
  .object({ workCenterIds: workCenterIdsSchema, at: utcDateSchema })
  .strict()

export const shiftOccurrencesBatchSchema = z
  .object({ workCenterIds: workCenterIdsSchema, from: utcDateSchema, to: utcDateSchema })
  .strict()
  .refine(body => body.from.getTime() < body.to.getTime(), {
    message: 'error.invalid_range',
    path: ['to'],
  })

export type ShiftsBatchInput = z.infer<typeof shiftsBatchSchema>
export type ShiftOccurrencesBatchInput = z.infer<typeof shiftOccurrencesBatchSchema>
