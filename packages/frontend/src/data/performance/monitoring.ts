import type { ApiClient, paths } from '@mes/api-client'
import type { PrivilegeCode } from '@mes/privileges'
import type { QueryClient } from '@tanstack/react-query'
import { z } from 'zod'
import type { WorkCenterEntry } from './monitoring-types'

export type Section =
  | 'state'
  | 'shift'
  | 'job'
  | 'production'
  | 'stops'
  | 'operators'
  | 'oee'
  | 'oeePrevious'
  | 'timeline'
  | 'signal'

export const SECTION_ORDER: readonly Section[] = [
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
]

// All the codes of a section are required
export const SECTION_PERMISSIONS: Record<Section, readonly PrivilegeCode[]> = {
  state: ['readUnplannedStops', 'readPlannedStops'],
  shift: ['readSchedules'],
  job: ['readJobOrders'],
  production: ['readJobOrders', 'readProductionAdjustments'],
  stops: ['readUnplannedStops', 'readPlannedStops'],
  operators: ['readOperators'],
  oee: ['readOee'],
  oeePrevious: ['readOee'],
  timeline: ['readJobOrders', 'readUnplannedStops', 'readPlannedStops'],
  signal: ['readEdgeDevices'],
}

// The sections a state change patches without a heavy recomputation
export const CHEAP_SECTIONS: readonly Section[] = [
  'state',
  'shift',
  'job',
  'stops',
  'operators',
  'signal',
]

export const MONITORING_REFRESH_MS = 60_000
export const MONITORING_ROOMS = [
  'job_order',
  'unplanned_stop',
  'planned_stop',
  'work_center',
] as const

export function permittedSections(
  can: (code: PrivilegeCode) => boolean,
  wanted: readonly Section[],
): Section[] {
  return SECTION_ORDER.filter(
    section => wanted.includes(section) && SECTION_PERMISSIONS[section].every(can),
  )
}

export function canSeeMonitoring(can: (code: PrivilegeCode) => boolean): boolean {
  return permittedSections(can, SECTION_ORDER).length > 0
}

export function canSeeOverview(can: (code: PrivilegeCode) => boolean): boolean {
  return can('readPlantMetrics') || canSeeMonitoring(can)
}

export const PRODUCTION_RANGES = ['currentShift', 'today', 'last7Days', 'last30Days'] as const
export type ProductionRange = (typeof PRODUCTION_RANGES)[number]
export const productionRangeSchema = z.enum(PRODUCTION_RANGES).catch('currentShift')

type WorkCentersAnswer =
  paths['/monitoring/work-centers']['get']['responses'][200]['content']['application/json']

const WORK_CENTERS_KEY = ['get', '/monitoring/work-centers'] as const

function toQuery(include: readonly Section[], workCenterIds?: readonly string[]) {
  return {
    include: SECTION_ORDER.filter(section => include.includes(section)).join(','),
    ...(workCenterIds ? { workCenterIds: [...workCenterIds].sort().join(',') } : {}),
  }
}

export function workCentersOptions(
  api: ApiClient,
  query: { include: readonly Section[]; workCenterIds?: readonly string[] },
  options: { timer: boolean },
) {
  return {
    ...api.$api.queryOptions('get', '/monitoring/work-centers', {
      params: { query: toQuery(query.include, query.workCenterIds) },
    }),
    ...(options.timer ? { refetchInterval: MONITORING_REFRESH_MS } : {}),
  }
}

// The first load reuses the entries other lists of the same include already hold and asks for the
// rest; the timer asks for all ids, so what the reused entries show is never older than a minute.
export function overviewRowsOptions(
  api: ApiClient,
  queryClient: QueryClient,
  ids: readonly string[],
  include: readonly Section[],
) {
  const base = workCentersOptions(api, { include, workCenterIds: ids }, { timer: true })
  const ownKey = base.queryKey
  const includeKey = toQuery(include).include
  return {
    ...base,
    enabled: ids.length > 0,
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<WorkCentersAnswer> => {
      const reused = new Map<string, WorkCenterEntry>()
      let reusedMeta: WorkCentersAnswer['meta'] | undefined
      if (queryClient.getQueryData(ownKey) === undefined) {
        for (const [key, data] of queryClient.getQueriesData<WorkCentersAnswer>({
          queryKey: WORK_CENTERS_KEY,
        })) {
          const other = (key[2] as { params?: { query?: { include?: string } } } | undefined)
            ?.params?.query?.include
          if (other !== includeKey || !data) continue
          let used = false
          for (const entry of data.data) {
            if (ids.includes(entry.workCenterId) && !reused.has(entry.workCenterId)) {
              reused.set(entry.workCenterId, entry)
              used = true
            }
          }
          if (used && !reusedMeta) reusedMeta = data.meta
        }
      }
      const missing = ids.filter(id => !reused.has(id))
      let meta = reusedMeta
      if (missing.length > 0) {
        const { data, error } = await api.fetchClient.GET('/monitoring/work-centers', {
          signal,
          params: { query: toQuery(include, missing) },
        })
        if (error || !data) throw error ?? new Error('the monitoring list answered no body')
        for (const entry of data.data) reused.set(entry.workCenterId, entry)
        meta = data.meta
      }
      if (!meta) throw new Error('the monitoring list has no meta')
      return {
        data: ids.flatMap(id => {
          const entry = reused.get(id)
          return entry ? [entry] : []
        }),
        meta,
      }
    },
  }
}

export function plantOptions(api: ApiClient) {
  return {
    ...api.$api.queryOptions('get', '/monitoring/plant'),
    refetchInterval: MONITORING_REFRESH_MS,
  }
}

export function productionOptions(api: ApiClient, range: ProductionRange) {
  return {
    ...api.$api.queryOptions('get', '/monitoring/production', { params: { query: { range } } }),
    meta: { realtime: false },
    ...(range === 'last7Days' || range === 'last30Days'
      ? { staleTime: Number.POSITIVE_INFINITY }
      : {}),
  }
}
