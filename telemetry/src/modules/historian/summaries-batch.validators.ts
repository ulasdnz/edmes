import { z } from 'zod'
import { objectIdSchema } from '../../utils/validators.js'
import { windowSchema } from './historian.validators.js'

const windowsSchema = z.array(windowSchema).max(500)

const itemSchema = z.object({
  tagId: objectIdSchema,
  produced: windowsSchema.optional(),
  speed: windowsSchema.optional(),
  latest: z.literal(true).optional(),
  device: z.literal(true).optional(),
})

export const summariesBatchSchema = z.object({
  items: z
    .array(itemSchema)
    .min(1)
    .max(200)
    .refine(items => new Set(items.map(item => item.tagId)).size === items.length, {
      message: 'validation.duplicate_tag_id',
    }),
})

export type SummariesBatchBody = z.infer<typeof summariesBatchSchema>
export type SummaryBatchRequest = SummariesBatchBody['items'][number]
