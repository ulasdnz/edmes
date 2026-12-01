import { useSession } from '@mes/frontend/core'
import type { WorkCenterEntry } from '@mes/frontend/data/performance/monitoring-types'
import { jobFiguresCurrent } from '@mes/frontend/domain'
import { formatInstant } from '@mes/frontend/time'
import { Skeleton } from '@mes/ui/components/skeleton'
import { StatePill } from '@mes/ui/components/state-pill'
import { cn } from '@mes/ui/lib/utils'
import type { TFunction } from 'i18next'
import { memo, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Elapsed } from '../monitoring/elapsed'
import { formatDuration, formatPercent, formatQuantity } from '../monitoring/format'
import { type PillState, pillState, stateLabelKey } from '../monitoring/state'

type Section = WorkCenterEntry['errors'][number]['section']

const BAND: Record<PillState, string> = {
  running: 'bg-state-running-bg text-state-running-fg',
  unplanned: 'bg-state-unplanned-bg text-state-unplanned-fg',
  planned: 'bg-state-planned-bg text-state-planned-fg',
  idle: 'bg-state-idle-bg text-state-idle-fg',
}

const FILL: Record<PillState, string> = {
  running: 'bg-state-running',
  unplanned: 'bg-state-unplanned',
  planned: 'bg-state-planned',
  idle: 'bg-state-idle',
}

// A section answered null: the reason the answer lacks it, or nothing when null is the answer
// (no job order is running)
function whyMissing(
  entry: WorkCenterEntry,
  section: Section,
): 'no_context' | 'unavailable' | 'hidden' | null {
  const error = entry.errors.find(item => item.section === section)
  if (!error) return null
  if (error.code === 'monitoring.no_context') return 'no_context'
  if (error.code === 'auth.insufficient_permissions') return 'hidden'
  return 'unavailable'
}

function Missing(props: { why: 'no_context' | 'unavailable' }): ReactNode {
  const { t } = useTranslation()
  return (
    <span className='text-text-3'>
      {props.why === 'no_context' ? t('monitoring.noContext') : t('monitoring.couldNotLoad')}
    </span>
  )
}

function initials(name: string | null): string {
  const words = (name ?? '').split(/\s+/).filter(Boolean)
  if (words.length === 0) return '?'
  const first = words[0] as string
  const last = words.length > 1 ? (words[words.length - 1] as string) : ''
  return `${[...first][0] ?? ''}${[...last][0] ?? ''}`.toLocaleUpperCase()
}

function Operators(props: { entry: WorkCenterEntry }): ReactNode {
  const { t } = useTranslation()
  const { operators } = props.entry
  if (operators === undefined) return null
  if (operators === null) {
    const why = whyMissing(props.entry, 'operators')
    if (why === 'hidden') return null
    return <Missing why={why ?? 'unavailable'} />
  }
  if (operators.length === 0) {
    return <span className='text-[13px] text-text-3'>{t('liveFloor.noOperator')}</span>
  }
  const [first] = operators
  return (
    <>
      <span className='flex -space-x-1.5'>
        {operators.slice(0, 3).map(operator => (
          <span
            key={operator.operatorId}
            title={operator.name ?? undefined}
            className='flex size-6 items-center justify-center rounded-full border border-surface bg-accent-bg text-[10.5px] font-semibold text-accent-hover'
          >
            {initials(operator.name)}
          </span>
        ))}
      </span>
      <span className='min-w-0 truncate text-[13px] text-text-2'>
        {first?.name}
        {operators.length > 1 ? ` +${operators.length - 1}` : ''}
      </span>
    </>
  )
}

function JobBlock(props: { entry: WorkCenterEntry }): ReactNode {
  const { t, i18n } = useTranslation()
  const { plantTimezone } = useSession()
  const { entry } = props
  const { job } = entry
  if (job === undefined) return null
  if (job === null) {
    const why = whyMissing(entry, 'job')
    if (why === 'hidden') return null
    if (why) return <Missing why={why} />
    const since = entry.state?.value === 'idle' ? entry.state.since : null
    return (
      <>
        <div className='text-text-3'>{t('liveFloor.noJob')}</div>
        {since && (
          <div className='text-[13px] text-text-3'>
            {t('liveFloor.lastJobEnded', {
              time: formatInstant(since, {
                timeZone: plantTimezone ?? 'UTC',
                locale: i18n.language,
                style: 'time',
              }),
            })}
          </div>
        )}
      </>
    )
  }
  return (
    <>
      <div className='font-mono text-[13px]'>{job.code}</div>
      <div className='text-[13px] text-text-3'>{job.productName ?? job.productCode}</div>
    </>
  )
}

function Figures(props: { entry: WorkCenterEntry; tone: PillState }): ReactNode {
  const { t, i18n } = useTranslation()
  const { entry } = props
  const { job, production } = entry
  if (job === undefined) return null
  if (job === null) {
    if (whyMissing(entry, 'job')) return null
    return <span className='text-[13px] text-text-3'>{t('liveFloor.noTargetIdle')}</span>
  }
  const uom = job.uom ? ` ${job.uom}` : ''
  const target = formatQuantity(job.targetQuantity, i18n.language)
  if (production === undefined) {
    return (
      <span className='text-[13px] text-text-2'>
        {t('liveFloor.target', { quantity: `${target}${uom}` })}
      </span>
    )
  }
  if (production === null) {
    const why = whyMissing(entry, 'production')
    return why && why !== 'hidden' ? <Missing why={why} /> : null
  }
  if (!jobFiguresCurrent(entry) || production.jobProduced === null) {
    return (
      <div className='flex flex-col gap-2' aria-busy='true'>
        <Skeleton className='h-3.5 w-3/4' />
        <Skeleton className='h-1.5 w-full' />
      </div>
    )
  }
  const ratio = job.targetQuantity > 0 ? production.jobProduced / job.targetQuantity : 0
  const percent = new Intl.NumberFormat(i18n.language, {
    style: 'percent',
    maximumFractionDigits: 0,
  }).format(ratio)
  return (
    <>
      <div className='mb-1.5 flex items-baseline justify-between gap-2 text-[13px]'>
        <span>
          <span className='font-semibold'>
            {formatQuantity(production.jobProduced, i18n.language)}
          </span>{' '}
          <span className='text-text-3'>
            / {target}
            {uom}
          </span>
        </span>
        <span className='font-semibold'>{percent}</span>
      </div>
      <div aria-hidden='true' className='h-1.5 overflow-hidden rounded-full bg-line-2'>
        <div
          className={cn('h-full rounded-full', FILL[props.tone])}
          style={{ width: `${Math.min(100, Math.max(0, ratio * 100))}%` }}
        />
      </div>
    </>
  )
}

function Speed(props: { entry: WorkCenterEntry }): ReactNode {
  const { t, i18n } = useTranslation()
  const { production, job } = props.entry
  if (production === undefined) return null
  let value: ReactNode
  let label = t('liveFloor.producedThisShift')
  if (production === null) {
    const why = whyMissing(props.entry, 'production')
    if (why === 'hidden') return null
    value = why ? <Missing why={why} /> : <span className='text-text-3'>–</span>
  } else if (production.speed) {
    label = t('liveFloor.speed')
    value = [formatQuantity(production.speed.value, i18n.language), production.speed.unit]
      .filter(Boolean)
      .join(' ')
  } else {
    value = [formatQuantity(production.produced, i18n.language), job?.uom].filter(Boolean).join(' ')
  }
  return (
    <div>
      <div className='text-xs text-text-3'>{label}</div>
      <div className='font-semibold'>{value}</div>
    </div>
  )
}

function oeeText(entry: WorkCenterEntry, language: string): ReactNode {
  const { oee } = entry
  if (oee === null) {
    const why = whyMissing(entry, 'oee')
    return why && why !== 'hidden' ? <Missing why={why} /> : <span className='text-text-3'>–</span>
  }
  if (oee === undefined) return null
  if (oee.status === 'no_context') return <Missing why='no_context' />
  if (oee.status === 'not_calculable') return <NotCalculable />
  return formatPercent(oee.oee, language)
}

function NotCalculable(): ReactNode {
  const { t } = useTranslation()
  return <span className='text-text-3'>{t('monitoring.notCalculable')}</span>
}

function Oee(props: { entry: WorkCenterEntry }): ReactNode {
  const { t, i18n } = useTranslation()
  if (props.entry.oee === undefined) return null
  if (props.entry.oee === null && whyMissing(props.entry, 'oee') === 'hidden') return null
  return (
    <div>
      <div className='text-xs text-text-3'>{t('liveFloor.shiftOee')}</div>
      <div className='font-semibold'>{oeeText(props.entry, i18n.language)}</div>
    </div>
  )
}

function labelFor(entry: WorkCenterEntry, t: TFunction, serverNow: Date): string {
  const name = [entry.name ?? entry.code, entry.name ? entry.code : null].filter(Boolean).join(' ')
  const state = entry.state
  if (!state) return name
  const duration = state.since
    ? ` ${formatDuration((serverNow.getTime() - Date.parse(state.since)) / 1000, t)}`
    : ''
  return `${name}, ${t(stateLabelKey(state.value))}${duration}`
}

export const Tile = memo(function Tile(props: { entry: WorkCenterEntry }): ReactNode {
  const { t } = useTranslation()
  const { serverClock } = useSession()
  const { entry } = props
  const { state } = entry
  const tone = state ? pillState(state.value) : 'idle'
  const stateGap = state === null ? whyMissing(entry, 'state') : null
  const showFoot = entry.production !== undefined || entry.oee !== undefined
  const operators = <Operators entry={entry} />
  return (
    <article
      aria-label={labelFor(entry, t, serverClock ? serverClock.now() : new Date())}
      className='flex flex-col overflow-hidden rounded-lg border border-line bg-surface'
    >
      {(state || (stateGap && stateGap !== 'hidden')) && (
        <div
          className={cn(
            'flex min-h-10 items-center justify-between gap-2 px-3.5 py-2 text-[12.5px] font-semibold',
            BAND[tone],
          )}
        >
          {state ? (
            <>
              <StatePill state={tone}>{t(stateLabelKey(state.value))}</StatePill>
              {state.since && (
                <span className='tabular-nums'>
                  <Elapsed since={state.since} />
                </span>
              )}
            </>
          ) : (
            <Missing why={stateGap === 'no_context' ? 'no_context' : 'unavailable'} />
          )}
        </div>
      )}
      <div className='flex flex-col gap-2.5 px-3.5 pt-3 pb-3.5'>
        <div className='flex items-baseline justify-between gap-2'>
          <span className='truncate text-[15px] font-semibold'>{entry.name ?? entry.code}</span>
          {entry.name && entry.code && (
            <span className='font-mono text-[12.5px] text-text-3'>{entry.code}</span>
          )}
        </div>
        {entry.job !== undefined && (
          <div className='min-h-10'>
            <JobBlock entry={entry} />
          </div>
        )}
        {entry.job !== undefined && (
          <div className='min-h-9'>
            <Figures entry={entry} tone={tone} />
          </div>
        )}
        {showFoot && (
          <div className='grid grid-cols-2 gap-2 border-t border-line-2 pt-2.5'>
            <Speed entry={entry} />
            <Oee entry={entry} />
          </div>
        )}
        {entry.operators !== undefined && (
          <div className='flex min-h-6.5 items-center gap-2'>{operators}</div>
        )}
      </div>
    </article>
  )
})
