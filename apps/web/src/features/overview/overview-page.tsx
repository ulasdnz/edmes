import { toApiError } from '@mes/api-client'
import { useAppCore, useCan, useRealtimeRooms, useSession } from '@mes/frontend/core'
import {
  MONITORING_ROOMS,
  type ProductionRange,
  permittedSections,
  plantOptions,
  type Section,
  workCentersOptions,
} from '@mes/frontend/data/performance/monitoring'
import type { WorkCenterEntry } from '@mes/frontend/data/performance/monitoring-types'
import { Skeleton } from '@mes/ui/components/skeleton'
import { type UseQueryResult, useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { apiErrorMessage, EmptyState, PageError } from '../../components/page-state'
import { ConnectionBanner } from '../monitoring/connection-banner'
import { OpenStops } from './open-stops'
import { OverviewHeader } from './overview-header'
import { PlantCards } from './plant-cards'
import { ProductionChart } from './production-chart'
import { WorkCenterRows } from './work-center-rows'

type WorkCentersAnswer = { data: WorkCenterEntry[] }

function SkeletonRows(): ReactNode {
  const { t } = useTranslation()
  return (
    <output aria-label={t('overview.rows.loading')} className='flex flex-col gap-2'>
      {[0, 1, 2, 3].map(placeholder => (
        <div
          key={placeholder}
          className='flex items-center gap-[18px] rounded-[14px] border border-line bg-surface px-[18px] py-3.5'
        >
          <Skeleton className='size-11 rounded-full' />
          <div className='flex flex-1 flex-col gap-2'>
            <Skeleton className='h-4 w-1/4' />
            <Skeleton className='h-3 w-1/2' />
          </div>
        </div>
      ))}
    </output>
  )
}

// Request 1 feeds the rows' order and the open stops; it fails or loads where they stand, the
// plant parts above stay
export function WorkCenters(props: {
  query: UseQueryResult<WorkCentersAnswer, unknown>
  include: readonly Section[]
}): ReactNode {
  const { t } = useTranslation()
  const { plantTimezone, serverClock } = useSession()
  const { query } = props
  if (query.isError && query.data === undefined) {
    const error = toApiError(query.error)
    return (
      <PageError
        title={t('overview.rows.loadFailed')}
        message={apiErrorMessage(error, t)}
        traceId={error.traceId}
        details={{
          code: error.code,
          status: error.status || undefined,
          occurredAt: (
            serverClock?.fromDevice(new Date(query.errorUpdatedAt)) ??
            new Date(query.errorUpdatedAt)
          ).toISOString(),
          timeZone: plantTimezone ?? 'UTC',
        }}
        onRetry={() => void query.refetch()}
      />
    )
  }
  if (!query.data) return <SkeletonRows />
  const entries = query.data.data
  if (entries.length === 0) {
    return (
      <EmptyState
        title={t('monitoring.noWorkCenters')}
        message={t('monitoring.noWorkCentersMessage')}
      />
    )
  }
  return (
    <>
      <WorkCenterRows entries={entries} />
      {props.include.includes('stops') && <OpenStops entries={entries} />}
    </>
  )
}

// The production chart reads `range` and reports a change through `onRangeChange`
export function OverviewPage(props: {
  range: ProductionRange
  onRangeChange: (range: ProductionRange) => void
}): ReactNode {
  const { api } = useAppCore()
  const { user } = useSession()
  const can = useCan()
  useRealtimeRooms(MONITORING_ROOMS)
  const canReadPlant = can('readPlantMetrics')
  const include = permittedSections(can, ['state', 'stops'])
  const plant = useQuery({ ...plantOptions(api), enabled: canReadPlant })
  const list = useQuery({
    ...workCentersOptions(api, { include }, { timer: false }),
    enabled: include.length > 0,
  })
  const openStopsShown = include.includes('stops') && (list.data?.data.length ?? 0) > 0

  return (
    <>
      <OverviewHeader plant={plant.data} canReadPlant={canReadPlant} />
      <ConnectionBanner />
      {canReadPlant && <PlantCards query={plant} openStopsAnchor={openStopsShown} />}
      {canReadPlant && (
        <ProductionChart
          range={props.range}
          onRangeChange={props.onRangeChange}
          userId={user?._id ?? ''}
        />
      )}
      {include.length > 0 && <WorkCenters query={list} include={include} />}
    </>
  )
}
