import { useSession } from '@mes/frontend/core'
import type { WorkCenterEntry } from '@mes/frontend/data/performance/monitoring-types'
import { openStops } from '@mes/frontend/domain'
import { formatInstant } from '@mes/frontend/time'
import { StatePill } from '@mes/ui/components/state-pill'
import { cn } from '@mes/ui/lib/utils'
import { TriangleAlertIcon } from 'lucide-react'
import { memo, type ReactNode, useId } from 'react'
import { useTranslation } from 'react-i18next'
import { Elapsed, useServerNow } from '../monitoring/elapsed'

const HEAD =
  'bg-surface-2 px-3.5 py-2 text-left text-xs font-semibold whitespace-nowrap text-text-2'
const CELL = 'border-t border-line-2 px-3.5 py-2.5 align-middle'

function usePlantTime(): (iso: string) => string {
  const { i18n } = useTranslation()
  const { plantTimezone } = useSession()
  return iso =>
    formatInstant(iso, { timeZone: plantTimezone ?? 'UTC', locale: i18n.language, style: 'time' })
}

// Ticks in its own leaf: "Overrun by 12 min" once the planned end has passed, "18 min left" before
function EndNote(props: { plannedEndAt: string }): ReactNode {
  const { t } = useTranslation()
  const now = useServerNow()
  const end = Date.parse(props.plannedEndAt)
  if (now > end) {
    return (
      <div className='flex items-center gap-1 text-[13px] font-semibold text-state-unplanned-fg'>
        <TriangleAlertIcon aria-hidden='true' className='size-3.5' />
        {t('overview.openStops.overrunBy', {
          minutes: Math.max(1, Math.floor((now - end) / 60_000)),
        })}
      </div>
    )
  }
  return (
    <div className='text-[13px] text-text-3'>
      {t('overview.openStops.left', { minutes: Math.ceil((end - now) / 60_000) })}
    </div>
  )
}

const StopRow = memo(function StopRow(props: {
  entry: WorkCenterEntry
  kind: 'unplanned' | 'planned'
}): ReactNode {
  const { t } = useTranslation()
  const time = usePlantTime()
  const { entry, kind } = props
  const unplanned = kind === 'unplanned' ? entry.stops?.unplanned : null
  const planned = kind === 'planned' ? entry.stops?.planned : null
  const stop = unplanned ?? planned
  if (!stop) return null
  const startedAt = unplanned ? unplanned.startAt : (planned?.startedAt ?? '')
  return (
    <tr>
      <td className={CELL}>
        <div className='font-semibold'>{entry.name ?? entry.code}</div>
        {entry.name && entry.code && (
          <div className='font-mono text-[12.5px] text-text-3'>{entry.code}</div>
        )}
      </td>
      <td className={CELL}>
        {unplanned ? (
          <StatePill state='unplanned'>{t('monitoring.state.unplanned_stop')}</StatePill>
        ) : (
          <StatePill state='planned'>{t('monitoring.state.planned_stop')}</StatePill>
        )}
      </td>
      <td className={CELL}>
        {stop.reasonId === null ? (
          <span className='inline-flex h-6 items-center rounded-xl bg-state-planned-bg px-[9px] text-[12.5px] font-semibold whitespace-nowrap text-state-planned-fg'>
            {t('overview.openStops.noReason')}
          </span>
        ) : (
          (stop.reasonName ?? '—')
        )}
      </td>
      <td className={CELL}>{t(`overview.openStops.sources.${stop.source}`)}</td>
      <td className={CELL}>{time(startedAt)}</td>
      <td className={cn(CELL, 'text-right font-semibold tabular-nums')}>
        <Elapsed since={startedAt} />
      </td>
      <td className={CELL}>
        {planned ? (
          <>
            <div>{time(planned.plannedEndAt)}</div>
            <EndNote plannedEndAt={planned.plannedEndAt} />
          </>
        ) : (
          <span className='text-text-3'>—</span>
        )}
      </td>
    </tr>
  )
})

// Every open stop of the user's work centers, most urgent first; read-only
export function OpenStops(props: { entries: readonly WorkCenterEntry[] }): ReactNode {
  const { t } = useTranslation()
  const titleId = useId()
  const now = useServerNow()
  const items = openStops(props.entries, now)
  const unplannedCount = items.filter(item => item.kind === 'unplanned').length
  return (
    <section
      id='open-stops'
      aria-labelledby={titleId}
      className='scroll-mt-4 rounded-lg border border-line bg-surface'
    >
      <div className='flex flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-3'>
        <h2 id={titleId} className='text-[17px] font-semibold'>
          {t('overview.openStops.title')}
        </h2>
        {items.length > 0 && (
          <span className='text-[13px] text-text-3'>
            {t('overview.openStops.counts', {
              unplanned: unplannedCount,
              planned: items.length - unplannedCount,
            })}
          </span>
        )}
      </div>
      {items.length === 0 ? (
        <p className='border-t border-line-2 px-4 py-6 text-center text-[13px] text-text-2'>
          {t('overview.openStops.none')}
        </p>
      ) : (
        <div className='overflow-x-auto'>
          <table
            aria-label={t('overview.openStops.title')}
            className='w-full min-w-[960px] text-[13.5px]'
          >
            <thead>
              <tr>
                <th scope='col' className={HEAD}>
                  {t('overview.openStops.workCenter')}
                </th>
                <th scope='col' className={HEAD}>
                  {t('overview.openStops.type')}
                </th>
                <th scope='col' className={HEAD}>
                  {t('overview.openStops.reason')}
                </th>
                <th scope='col' className={HEAD}>
                  {t('overview.openStops.source')}
                </th>
                <th scope='col' className={HEAD}>
                  {t('overview.openStops.started')}
                </th>
                <th scope='col' className={cn(HEAD, 'text-right')}>
                  {t('overview.openStops.elapsed')}
                </th>
                <th scope='col' className={HEAD}>
                  {t('overview.openStops.plannedEnd')}
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map(item => (
                <StopRow
                  key={`${item.entry.workCenterId}-${item.kind}`}
                  entry={item.entry}
                  kind={item.kind}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}
