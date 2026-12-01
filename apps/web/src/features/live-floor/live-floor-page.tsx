import { toApiError } from '@mes/api-client'
import { useAppCore, useCan, useRealtimeRooms, useSession } from '@mes/frontend/core'
import {
  MONITORING_ROOMS,
  permittedSections,
  workCentersOptions,
} from '@mes/frontend/data/performance/monitoring'
import type { WorkCenterEntry } from '@mes/frontend/data/performance/monitoring-types'
import { formatInstant } from '@mes/frontend/time'
import { Skeleton } from '@mes/ui/components/skeleton'
import { useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { apiErrorMessage, EmptyState, NoPermission, PageError } from '../../components/page-state'
import { ConnectionBanner } from '../monitoring/connection-banner'
import type { StateFilter } from '../monitoring/state'
import { StateFilterChips } from './state-filter'
import { Tile } from './tile'

const GRID = 'grid grid-cols-[repeat(auto-fill,minmax(250px,1fr))] gap-4'
const WANTED = ['state', 'job', 'production', 'oee', 'operators'] as const

function compareCode(a: string | null, b: string | null): number {
  if (a === b) return 0
  if (a === null) return 1
  if (b === null) return -1
  return a.localeCompare(b)
}

function SkeletonTiles(): ReactNode {
  const { t } = useTranslation()
  return (
    <output aria-label={t('liveFloor.loading')} className={GRID}>
      {[0, 1, 2, 3, 4, 5].map(placeholder => (
        <div
          key={placeholder}
          className='flex flex-col gap-3 rounded-lg border border-line bg-surface p-4'
        >
          <Skeleton className='h-6 w-1/2' />
          <Skeleton className='h-4 w-3/4' />
          <Skeleton className='h-3.5 w-full' />
          <Skeleton className='h-3.5 w-2/3' />
        </div>
      ))}
    </output>
  )
}

function Header(props: {
  entries: readonly WorkCenterEntry[]
  shifts: readonly { shiftId: string; name: string; startedAt: string; endsAt: string }[]
}): ReactNode {
  const { t, i18n } = useTranslation()
  const { plantTimezone } = useSession()
  const time = (instant: string) =>
    formatInstant(instant, {
      timeZone: plantTimezone ?? 'UTC',
      locale: i18n.language,
      style: 'time',
    })
  const parts = [t('liveFloor.count', { count: props.entries.length })]
  for (const shift of props.shifts) {
    parts.push(`${shift.name} ${time(shift.startedAt)}–${time(shift.endsAt)}`)
  }
  let latest: string | null = null
  for (const entry of props.entries) {
    const asOf = entry.oee?.asOf
    if (asOf && (latest === null || Date.parse(asOf) > Date.parse(latest))) latest = asOf
  }
  if (latest) parts.push(t('liveFloor.oeeUpdated', { time: time(latest) }))
  return <p className='text-[13px] text-text-3'>{parts.join(' · ')}</p>
}

export function LiveFloorPage(props: {
  state?: StateFilter
  onStateChange: (state?: StateFilter) => void
}): ReactNode {
  const { t } = useTranslation()
  const { api } = useAppCore()
  const { plantTimezone, serverClock } = useSession()
  const can = useCan()
  const include = permittedSections(can, WANTED)
  useRealtimeRooms(MONITORING_ROOMS)
  const query = useQuery({
    ...workCentersOptions(api, { include }, { timer: true }),
    enabled: include.length > 0,
  })

  if (include.length === 0) {
    return (
      <NoPermission
        title={t('access.noPageTitle', { page: t('nav.liveFloor') })}
        message={t('access.noPageMonitoring')}
      />
    )
  }
  const title = (
    <h1 className='font-display text-[28px] leading-[1.15] font-semibold'>{t('nav.liveFloor')}</h1>
  )
  if (query.isError && query.data === undefined) {
    const error = toApiError(query.error)
    return (
      <>
        {title}
        <PageError
          title={t('liveFloor.loadFailed')}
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
      </>
    )
  }
  if (!query.data) {
    return (
      <>
        {title}
        <SkeletonTiles />
      </>
    )
  }

  const entries = [...query.data.data].sort(
    (a, b) => compareCode(a.code, b.code) || a.workCenterId.localeCompare(b.workCenterId),
  )
  if (entries.length === 0) {
    return (
      <>
        {title}
        <EmptyState
          title={t('monitoring.noWorkCenters')}
          message={t('monitoring.noWorkCentersMessage')}
        />
      </>
    )
  }
  const counts = { running: 0, unplanned_stop: 0, planned_stop: 0, idle: 0 }
  for (const entry of entries) {
    if (entry.state) counts[entry.state.value]++
  }
  // Without the state section the chips are hidden and a filter in the address cannot be undone
  const filter = include.includes('state') ? props.state : undefined
  const shown = filter ? entries.filter(entry => entry.state?.value === filter) : entries

  return (
    <>
      <div className='flex flex-col gap-1'>
        {title}
        <Header entries={entries} shifts={query.data.meta.shifts ?? []} />
      </div>
      {include.includes('state') ? (
        <StateFilterChips
          value={filter}
          total={entries.length}
          counts={counts}
          onChange={props.onStateChange}
        />
      ) : null}
      <ConnectionBanner />
      {shown.length === 0 ? (
        <p className='px-1 py-8 text-center text-[13px] text-text-2'>
          {t('liveFloor.noneInState')}
        </p>
      ) : (
        <div className={GRID}>
          {shown.map(entry => (
            <Tile key={entry.workCenterId} entry={entry} />
          ))}
        </div>
      )}
    </>
  )
}
