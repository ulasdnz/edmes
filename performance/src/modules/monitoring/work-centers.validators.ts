import { z } from 'zod'
import { objectIdSchema } from '../../utils/validators.js'

export const SECTIONS = [
  'state',
  'shift',
  'job',
  'production',
  'stops',
  'operators',
  'oee',
  'oeePrevious',
  'timeline',
  'signal',
] as const

export type Section = (typeof SECTIONS)[number]

export const DEFAULT_SECTIONS: Section[] = ['state', 'job']

// A comma-separated list; an empty value has no item, and each list needs at least one
const csv = z.string().transform(v =>
  v
    .split(',')
    .map(s => s.trim())
    .filter(Boolean),
)

export const monitoringWorkCentersQuerySchema = z.object({
  workCenterIds: csv.pipe(z.array(objectIdSchema).min(1)).optional().meta({
    description:
      'Comma-separated work center ids. Ids the caller cannot see, virtual work centers and archived work centers are left out; without it, every active physical work center the caller can see.',
  }),
  include: csv
    .pipe(z.array(z.enum(SECTIONS)).min(1))
    .optional()
    .meta({
      description: `Comma-separated sections of ${SECTIONS.join(', ')}. Default state,job.`,
    }),
})

export type MonitoringWorkCentersQuery = z.infer<typeof monitoringWorkCentersQuerySchema>
