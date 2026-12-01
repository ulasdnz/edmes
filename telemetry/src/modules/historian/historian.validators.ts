import { utcDateSchema } from '@mes/core'
import { z } from 'zod'
import { objectIdSchema } from '../../utils/validators.js'

export const tagIdParamSchema = z.object({
  tagId: objectIdSchema,
})

export const rangeQuerySchema = z.object({
  from: utcDateSchema,
  to: utcDateSchema,
})

export const samplesQuerySchema = rangeQuerySchema.extend({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(250_000).default(100),
  previous: z.enum(['true', 'false']).default('false'),
})

export const seriesQuerySchema = rangeQuerySchema.extend({
  targetPoints: z.coerce.number().int().min(10).max(5000).default(1000),
})

const INTERVAL_MAP: Record<string, number> = {
  '1m': 60_000,
  '5m': 300_000,
  '15m': 900_000,
  '30m': 1_800_000,
  '1h': 3_600_000,
  '4h': 14_400_000,
  '8h': 28_800_000,
  '1d': 86_400_000,
}

export const stateDurationsQuerySchema = rangeQuerySchema.extend({
  // limit=1 with after-inclusive ($gte) pagination would stall: every subsequent
  // chunk would return only the boundary sample as nextCursor, never advancing.
  // Minimum of 2 guarantees forward progress per chunk.
  limit: z.coerce.number().int().min(2).max(1000).default(500),
  after: utcDateSchema.optional(),
})

export const rollupQuerySchema = rangeQuerySchema.extend({
  interval: z.string().refine(val => val in INTERVAL_MAP, {
    message: 'validation.invalid_interval',
  }),
  fn: z.enum(['avg', 'min', 'max', 'sum', 'count']),
})

export const windowSchema = z
  .object({ from: utcDateSchema, to: utcDateSchema })
  // An instant that failed its own check reaches this refine as the raw string; its error is
  // already reported, so only two parsed instants are compared
  .refine(w => !(w.from instanceof Date && w.to instanceof Date) || w.to > w.from, {
    message: 'validation.range_invalid',
  })

export const multiWindowSchema = z.object({
  windows: z.array(windowSchema).min(1).max(500),
})

export const parseInterval = (interval: string): number => {
  const intervalMs = INTERVAL_MAP[interval]
  if (intervalMs === undefined) throw new Error('validation.invalid_interval')
  return intervalMs
}

export type RangeQuery = z.infer<typeof rangeQuerySchema>
export type SamplesQuery = z.infer<typeof samplesQuerySchema>
export type SeriesQuery = z.infer<typeof seriesQuerySchema>
export type RollupQuery = z.infer<typeof rollupQuerySchema>
export type StateDurationsQuery = z.infer<typeof stateDurationsQuerySchema>
export type MultiWindowBody = z.infer<typeof multiWindowSchema>
