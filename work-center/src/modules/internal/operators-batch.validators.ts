import { z } from 'zod'
import { workCenterIdsSchema } from './work-centers-batch.validators.js'

export const activeOperatorsBatchSchema = z.object({ workCenterIds: workCenterIdsSchema }).strict()

export type ActiveOperatorsBatchInput = z.infer<typeof activeOperatorsBatchSchema>
