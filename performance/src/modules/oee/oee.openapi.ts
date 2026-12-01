/**
 * OEE OpenAPI path registrations.
 */

import { z } from 'zod'
import type { ZodOpenApiPathsObject } from 'zod-openapi'
import { securityRequirement } from '../../lib/openapi/setup.js'
import { oeeQuerySchema, oeeSeriesQuerySchema } from './oee.validators.js'

const statusSchema = z.enum(['ok', 'no_context', 'not_calculable'])

const diagnosticSchema = z.object({
  code: z.string(),
  severity: z.enum(['info', 'warning', 'error']),
  context: z.record(z.string(), z.unknown()).optional(),
})

// A virtual work center composed by average or by weight has no figures
const factorSchema = <Figures extends z.ZodType>(figures: Figures) =>
  z.object({
    percentage: z.number(),
    status: statusSchema,
    diagnostics: z.array(diagnosticSchema),
    ratio: z.number(),
    figures: figures.nullable(),
  })

const oeeResultSchema = z.object({
  workCenterId: z.string(),
  // Null when the named shift does not exist
  range: z.object({ from: z.string(), to: z.string() }).nullable(),
  availability: factorSchema(
    z.object({
      plannedMs: z.number(),
      runMs: z.number(),
      downtimeMs: z.number(),
      excludedStopMs: z.number(),
    }),
  ),
  productivity: factorSchema(
    z.object({
      actualOutput: z.number(),
      idealOutput: z.number(),
      jobs: z.array(
        z.object({
          jobOrderId: z.string(),
          runMs: z.number(),
          ratio: z.number(),
          actualOutput: z.number(),
          idealOutput: z.number(),
        }),
      ),
    }),
  ),
  quality: factorSchema(
    z.object({
      total: z.number(),
      good: z.number(),
      oeeScrap: z.number(),
      excludedScrap: z.number(),
    }),
  ),
  oee: z.object({
    percentage: z.number(),
    status: statusSchema,
    diagnostics: z.array(diagnosticSchema),
    ratio: z.number(),
  }),
  diagnostics: z.array(diagnosticSchema),
})

const oeeSeriesSchema = z.object({
  workCenterId: z.string(),
  step: z.literal('hour'),
  total: oeeResultSchema,
  buckets: z.array(oeeResultSchema.extend({ from: z.string(), to: z.string() })),
})

export const oeePaths: ZodOpenApiPathsObject = {
  '/oee': {
    get: {
      tags: ['OEE'],
      security: securityRequirement,
      summary: 'OEE of a work center over a named range or from/to (requires readOee)',
      requestParams: { query: oeeQuerySchema },
      responses: {
        '200': {
          description: 'Each factor with its percentage, unrounded ratio and figures',
          content: { 'application/json': { schema: z.object({ data: oeeResultSchema }) } },
        },
        '400': { description: 'Invalid query parameters, or both or neither range forms' },
        '403': { description: 'Forbidden' },
        '404': { description: 'Work center not found or not visible' },
        '409': {
          description:
            'error.tag_kind_mismatch: the tag bound to a work center cannot measure its productivity mode',
        },
        '503': { description: 'A service the OEE reads cannot answer' },
      },
    },
  },
  '/oee/series': {
    get: {
      tags: ['OEE'],
      security: securityRequirement,
      summary:
        'OEE of a work center over a range and each plant clock hour in it (requires readOee)',
      requestParams: { query: oeeSeriesQuerySchema },
      responses: {
        '200': {
          description: 'The total and one result per hour, the last one partial',
          content: { 'application/json': { schema: z.object({ data: oeeSeriesSchema }) } },
        },
        '400': { description: 'Invalid query parameters' },
        '403': { description: 'Forbidden' },
        '404': { description: 'Work center not found or not visible' },
        '409': {
          description:
            'error.tag_kind_mismatch: the tag bound to a work center cannot measure its productivity mode',
        },
        '503': { description: 'A service the OEE reads cannot answer' },
      },
    },
  },
}
