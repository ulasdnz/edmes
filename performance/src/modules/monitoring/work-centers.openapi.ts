/**
 * Monitoring work centers OpenAPI path registration.
 */

import { z } from 'zod'
import type { ZodOpenApiPathsObject } from 'zod-openapi'
import { securityRequirement } from '../../lib/openapi/setup.js'
import { monitoringWorkCentersQuerySchema, SECTIONS } from './work-centers.validators.js'

// Instants are ISO 8601 UTC ending in Z
const instant = z.string()

const shiftSchema = z.object({
  shiftId: z.string(),
  name: z.string(),
  startedAt: instant,
  endsAt: instant,
})

const ratiosSchema = z.object({
  status: z.enum(['ok', 'no_context', 'not_calculable']),
  oee: z.number(),
  availability: z.number(),
  productivity: z.number(),
  quality: z.number(),
})

const rowSchema = z.object({
  workCenterId: z.string(),
  code: z.string().nullable(),
  name: z.string().nullable(),
  state: z
    .object({
      value: z.enum(['running', 'unplanned_stop', 'planned_stop', 'idle']),
      since: instant.nullable(),
      asOf: instant,
    })
    .nullable()
    .optional(),
  shift: shiftSchema.nullable().optional(),
  job: z
    .object({
      jobOrderId: z.string(),
      code: z.string(),
      productId: z.string(),
      productCode: z.string().nullable(),
      productName: z.string().nullable(),
      uom: z.string().nullable(),
      targetQuantity: z.number(),
      plannedStartAt: instant.nullable(),
      dueAt: instant.nullable(),
      startTime: instant,
    })
    .nullable()
    .optional(),
  production: z
    .object({
      produced: z.number(),
      good: z.number(),
      scrap: z.number(),
      adjustments: z.number(),
      expected: z.number(),
      plannedSeconds: z.number(),
      jobProduced: z.number().nullable(),
      pace: z.enum(['on_pace', 'behind', 'not_started']).nullable(),
      speed: z
        .object({ value: z.number(), occurredAt: instant, unit: z.string().nullable() })
        .nullable(),
      asOf: instant,
    })
    .nullable()
    .optional(),
  stops: z
    .object({
      unplanned: z
        .object({
          unplannedStopId: z.string(),
          reasonId: z.string().nullable(),
          reasonName: z.string().nullable(),
          source: z.enum(['run_mode', 'manual']),
          startAt: instant,
        })
        .nullable(),
      planned: z
        .object({
          plannedStopId: z.string(),
          reasonId: z.string(),
          reasonName: z.string().nullable(),
          source: z.enum(['manual', 'scheduled', 'converted', 'template']),
          startedAt: instant,
          plannedEndAt: instant,
        })
        .nullable(),
    })
    .nullable()
    .optional(),
  operators: z
    .array(z.object({ operatorId: z.string(), name: z.string().nullable(), checkedInAt: instant }))
    .nullable()
    .optional(),
  oee: ratiosSchema.extend({ asOf: instant }).nullable().optional(),
  oeePrevious: ratiosSchema.extend({ from: instant, to: instant }).nullable().optional(),
  timeline: z
    .array(
      z.object({
        kind: z.enum(['running', 'unplanned_stop', 'planned_stop', 'idle']),
        from: instant,
        to: instant,
        reasonId: z.string().nullable(),
        jobOrderId: z.string().nullable(),
      }),
    )
    .nullable()
    .optional(),
  signal: z.enum(['receiving', 'not_receiving']).nullable().optional(),
  // One entry per asked section that is null because it failed, is not allowed, or has no shift.
  // error.tag_kind_mismatch: the work center's tag cannot measure its productivity mode
  errors: z.array(
    z.object({
      section: z.enum(SECTIONS),
      code: z.enum([
        'monitoring.section_unavailable',
        'auth.insufficient_permissions',
        'monitoring.no_context',
        'error.tag_kind_mismatch',
      ]),
      message: z.string(),
    }),
  ),
})

const metaSchema = z.object({
  serverTime: instant,
  // Only for a caller with readSchedules; null when the shifts could not be read
  shifts: z
    .array(shiftSchema.extend({ workCenterCount: z.number() }))
    .nullable()
    .optional(),
})

export const monitoringWorkCentersPaths: ZodOpenApiPathsObject = {
  '/monitoring/work-centers': {
    get: {
      tags: ['Monitoring'],
      security: securityRequirement,
      summary: 'The asked sections of many work centers over their current shift',
      description:
        'Covers the caller work centers only, physical ones. A section not asked is absent; one asked that failed, that the caller may not read, or that has no current shift is null with an entry in errors. Sections and their permissions: state and stops readUnplannedStops and readPlannedStops; shift readSchedules; job readJobOrders; production readJobOrders and readProductionAdjustments; operators readOperators; oee and oeePrevious readOee; timeline readJobOrders, readUnplannedStops and readPlannedStops; signal readEdgeDevices.',
      requestParams: { query: monitoringWorkCentersQuerySchema },
      responses: {
        '200': {
          description: 'One entry per answered work center, in the order asked',
          content: {
            'application/json': {
              schema: z.object({ data: z.array(rowSchema), meta: metaSchema }),
            },
          },
        },
        '400': { description: 'A malformed work center id or an unknown section' },
        '503': { description: 'The work center snapshots cannot be read' },
      },
    },
  },
}
