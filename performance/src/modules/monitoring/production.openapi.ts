/**
 * Monitoring production chart OpenAPI path registration.
 */

import { z } from 'zod'
import type { ZodOpenApiPathsObject } from 'zod-openapi'
import { securityRequirement } from '../../lib/openapi/setup.js'
import { monitoringProductionQuerySchema, PRODUCTION_RANGES } from './production.validators.js'

// Instants are ISO 8601 UTC ending in Z
const instant = z.string()

const bucketSchema = z.object({
  from: instant,
  to: instant,
  // The shift name and plant date of a shift bucket, the plant date it starts on for one outside
  // the shifts; null for time and day buckets
  label: z.string().nullable(),
  // last7Days only: true for a step no shift occurrence covers, false for a shift occurrence
  outsideShifts: z.boolean().optional(),
  good: z.number(),
  plan: z.number(),
  scrap: z.number(),
})

const totalsSchema = z.object({
  good: z.number(),
  plan: z.number(),
  scrap: z.number(),
  planMinutes: z.number(),
  // currentShift only
  planAtEnd: z.number().nullable(),
  // currentShift only, and null while the plan to now is 0
  forecastAtEnd: z.number().nullable(),
})

const seriesSchema = z.object({
  uom: z.string().nullable(),
  buckets: z.array(bucketSchema),
  totals: totalsSchema,
})

const stepSchema = z.union([
  z.object({ kind: z.literal('time'), seconds: z.number() }),
  z.object({ kind: z.literal('day') }),
  z.object({ kind: z.literal('shift') }),
])

const productionSchema = z.object({
  range: z
    .object({ name: z.enum(PRODUCTION_RANGES), from: instant, to: instant, end: instant })
    .nullable(),
  step: stepSchema.nullable(),
  series: z.array(seriesSchema),
  asOf: instant.nullable(),
  // One entry per code for the work centers left out because their own pass failed; empty when none
  errors: z.array(
    z.object({
      part: z.literal('production'),
      code: z.enum(['monitoring.section_unavailable', 'error.tag_kind_mismatch']),
      workCenterIds: z.array(z.string()),
      message: z.string(),
    }),
  ),
})

export const monitoringProductionPaths: ZodOpenApiPathsObject = {
  '/monitoring/production': {
    get: {
      tags: ['Monitoring'],
      security: securityRequirement,
      summary: 'Good output against plan for every active physical work center, step by step',
      description:
        'Needs readPlantMetrics only and covers the whole plant, whatever the caller work centers. One series per unit; each bucket holds its own values, not cumulative ones. last7Days steps are the shift occurrences of the work centers and, with outsideShifts true, the parts of the range no occurrence covers, each labelled with the plant date it starts on; a step outside the shifts whose good, plan and scrap are zero in every unit is left out, while every shift occurrence keeps its step. currentShift covers the work centers with a shift now, each inside its own shift, and without any answers range, step and asOf null with no series. A work center whose own pass failed (such as error.tag_kind_mismatch) is left out of the chart and named in errors; a dependency that did not answer fails the whole chart with 503.',
      requestParams: { query: monitoringProductionQuerySchema },
      responses: {
        '200': {
          description: 'The chart over the range',
          content: { 'application/json': { schema: z.object({ data: productionSchema }) } },
        },
        '400': { description: 'range missing or unknown' },
        '403': { description: 'The caller lacks readPlantMetrics' },
        '503': {
          description:
            'A dependency did not answer, or a call the passes needed failed: monitoring.section_unavailable',
        },
      },
    },
  },
}
