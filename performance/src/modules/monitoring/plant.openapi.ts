/**
 * Monitoring plant cards OpenAPI path registration.
 */

import { z } from 'zod'
import type { ZodOpenApiPathsObject } from 'zod-openapi'
import { securityRequirement } from '../../lib/openapi/setup.js'

// Instants are ISO 8601 UTC ending in Z
const instant = z.string()

// A factor with no weight is null: productivity with no job run time, quality with no net run
// time; the OEE is 0 when availability or productivity is 0, A × P × Q when all three are numbers,
// else null
const ratiosSchema = z.object({
  status: z.enum(['ok', 'no_context']),
  oee: z.number().nullable(),
  availability: z.number(),
  productivity: z.number().nullable(),
  quality: z.number().nullable(),
})

const plantSchema = z.object({
  oee: z
    .object({
      current: ratiosSchema.extend({ asOf: instant }),
      // The same work centers, each over its own previous shift; null when none has one
      previous: ratiosSchema.nullable(),
      workCenterCount: z.number(),
    })
    .nullable(),
  states: z
    .object({
      running: z.number(),
      unplanned_stop: z.number(),
      planned_stop: z.number(),
      idle: z.number(),
      total: z.number(),
      overrunPlannedStops: z.number(),
    })
    .nullable(),
  shifts: z
    .array(
      z.object({
        shiftId: z.string(),
        name: z.string(),
        startedAt: instant,
        endsAt: instant,
        workCenterCount: z.number(),
      }),
    )
    .nullable(),
  // One entry per part that failed, or whose previous shift could not be read; and, with
  // workCenterIds, one per code for the work centers oee left out because their own pass failed,
  // and one for those whose current-shift productivity left out a job that cannot be calculated
  errors: z.array(
    z.object({
      part: z.enum(['oee', 'states', 'shifts']),
      code: z.enum([
        'monitoring.section_unavailable',
        'error.tag_kind_mismatch',
        'monitoring.productivity_not_calculable',
      ]),
      workCenterIds: z.array(z.string()).optional(),
      message: z.string(),
    }),
  ),
})

export const monitoringPlantPaths: ZodOpenApiPathsObject = {
  '/monitoring/plant': {
    get: {
      tags: ['Monitoring'],
      security: securityRequirement,
      summary: 'Plant OEE, work centers by state and the current shifts',
      description:
        'Needs readPlantMetrics only and covers every active physical work center, whatever the caller work centers. The OEE composes the work centers with a shift now in time, each inside its own shift. Each part is isolated: a part whose dependency did not answer is null with an entry in errors, and the answer is still 200. A work center whose own pass failed (such as error.tag_kind_mismatch) is left out of the OEE and named in an errors entry with workCenterIds; with every work center left out, oee is null. A job order whose productivity cannot be calculated (such as one with no product standard) is left out of the productivity weights, and its work centers are named in a monitoring.productivity_not_calculable entry.',
      responses: {
        '200': {
          description: 'The three parts',
          content: {
            'application/json': {
              schema: z.object({ data: plantSchema, meta: z.object({ serverTime: instant }) }),
            },
          },
        },
        '403': { description: 'The caller lacks readPlantMetrics' },
      },
    },
  },
}
