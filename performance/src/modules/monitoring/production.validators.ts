import { z } from 'zod'

export const PRODUCTION_RANGES = ['currentShift', 'today', 'last7Days', 'last30Days'] as const

export type ProductionRange = (typeof PRODUCTION_RANGES)[number]

export const monitoringProductionQuerySchema = z.object({
  range: z.enum(PRODUCTION_RANGES).meta({
    description:
      'The period and its fixed step: currentShift in 24 equal steps, today by plant hour, last7Days by shift occurrence and by each stretch outside the shifts, last30Days by plant day.',
  }),
})

export type MonitoringProductionQuery = z.infer<typeof monitoringProductionQuerySchema>
