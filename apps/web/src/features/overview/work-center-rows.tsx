import { useAppCore, useCan } from '@mes/frontend/core'
import {
  overviewRowsOptions,
  permittedSections,
  type Section,
} from '@mes/frontend/data/performance/monitoring'
import type { WorkCenterEntry } from '@mes/frontend/data/performance/monitoring-types'
import { changeInPoints, jobFiguresCurrent, mostUrgent } from '@mes/frontend/domain'
import { Button } from '@mes/ui/components/button'
import { Skeleton } from '@mes/ui/components/skeleton'
import { cn } from '@mes/ui/lib/utils'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { ChevronRightIcon } from 'lucide-react'
import { memo, type ReactNode, useId } from 'react'
import { useTranslation } from 'react-i18next'
import { Elapsed, useServerNow } from '../monitoring/elapsed'
import { formatPercent, formatPoints, formatQuantity } from '../monitoring/format'
import { initials, Missing, whyMissing } from '../monitoring/sections'
import { type PillState, pillState, stateLabelKey } from '../monitoring/state'
import { TimelineBar, TimelineLegend } from './timeline-bar'

const MAX_ROWS = 8
const WANTED: readonly Section[] = [
  'shift',
  'job',
  'production',
  'oee',
  'oeePrevious',
  'timeline',
  'operators',
  'signal',
]

const GRID =
  'grid grid-cols-[44px_minmax(230px,1.3fr)_minmax(250px,1.3fr)_minmax(170px,.82fr)_minmax(175px,.85fr)] items-center gap-x-[18px]'
const CELL = 'flex min-w-0 flex-col gap-1 border-l border-line-2 pl-[18px]'

// Whether the row's own details (request 2) are still on their way, failed, or answered
type Status = 'loading' | 'failed' | 'ready'

const SHAPE: Record<PillState, { shape: string; className: string }> = {
  running: {
    shape: 'play',
    className:
      'bg-state-running text-white before:bg-current before:[clip-path:polygon(15%_0,100%_50%,15%_100%)]',
  },
  unplanned: {
    shape: 'octagon',
    className:
      'bg-state-unplanned text-white before:bg-current before:[clip-path:polygon(30%_0,70%_0,100%_30%,100%_70%,70%_100%,30%_100%,0_70%,0_30%)]',
  },
  planned: {
    shape: 'pause',
    className:
      'bg-state-planned text-text before:bg-[linear-gradient(90deg,currentColor_0_35%,transparent_35%_65%,currentColor_65%)]',
  },
  idle: {
    shape: 'ring',
    className:
      'bg-state-idle text-white before:rounded-full before:border-[2.5px] before:border-current',
  },
}

const PACE = {
  on_pace: 'bg-state-running-bg text-state-running-fg',
  behind: 'bg-state-unplanned-bg text-state-unplanned-fg',
  not_started: 'bg-state-idle-bg text-state-idle-fg',
} as const

const FACTORS = [
  { key: 'availability', fill: 'from-oee-availability-light to-oee-availability' },
  { key: 'productivity', fill: 'from-oee-productivity-light to-oee-productivity' },
  { key: 'quality', fill: 'from-oee-quality-light to-oee-quality' },
] as const

const clamp = (ratio: number) => Math.min(1, Math.max(0, ratio))

function Shape(props: { tone: PillState | null }): ReactNode {
  if (!props.tone) {
    return <span aria-hidden='true' className='size-11 rounded-full bg-line-2' />
  }
  const { shape, className } = SHAPE[props.tone]
  return (
    <span
      aria-hidden='true'
      data-shape={shape}
      className={cn(
        "flex size-11 items-center justify-center rounded-full before:size-[15px] before:content-['']",
        className,
      )}
    />
  )
}

function Signal(props: { value: WorkCenterEntry['signal'] }): ReactNode {
  const { t } = useTranslation()
  if (!props.value) return null
  const receiving = props.value === 'receiving'
  const label = receiving ? t('overview.rows.receiving') : t('overview.rows.notReceiving')
  return (
    <i
      role='img'
      aria-label={label}
      title={label}
      className={cn(
        'size-2 flex-none rounded-full',
        receiving ? 'bg-state-running' : 'border-[1.5px] border-solid border-border bg-transparent',
      )}
    />
  )
}

function Lines(): ReactNode {
  return (
    <div className='flex flex-col gap-2' aria-busy='true'>
      <Skeleton className='h-3.5 w-3/4' />
      <Skeleton className='h-3 w-1/2' />
    </div>
  )
}

function Figures(props: { details: WorkCenterEntry }): ReactNode {
  const { t, i18n } = useTranslation()
  const { job, production } = props.details
  if (!job) return null
  const uom = job.uom ? ` ${job.uom}` : ''
  const target = formatQuantity(job.targetQuantity, i18n.language)
  if (production === undefined) {
    return (
      <span className='text-[13px] text-text-2'>
        {t('overview.rows.target', { quantity: `${target}${uom}` })}
      </span>
    )
  }
  if (production === null) {
    const why = whyMissing(props.details, 'production')
    return why && why !== 'hidden' ? <Missing why={why} /> : null
  }
  if (!jobFiguresCurrent(props.details) || production.jobProduced === null) return <Lines />
  const ratio = job.targetQuantity > 0 ? production.jobProduced / job.targetQuantity : 0
  return (
    <>
      <span className='flex items-center justify-between gap-2'>
        <span className='whitespace-nowrap'>
          <span className='text-[17px] leading-[1.2] font-semibold'>
            {formatQuantity(production.jobProduced, i18n.language)}
          </span>{' '}
          <span className='text-text-3'>
            / {target}
            {uom}
          </span>
        </span>
        {production.pace && (
          <span
            className={cn(
              'inline-flex min-h-6.5 items-center rounded-[13px] px-[11px] text-[13px] font-semibold whitespace-nowrap',
              PACE[production.pace],
            )}
          >
            {t(`overview.rows.pace.${production.pace}`)}
          </span>
        )}
      </span>
      <span aria-hidden='true' className='relative mt-1 block h-[5px] rounded-[3px] bg-line-2'>
        <span
          className='absolute inset-y-0 left-0 rounded-[3px] bg-text'
          style={{ width: `${clamp(ratio) * 100}%` }}
        />
      </span>
    </>
  )
}

function Job(props: { details: WorkCenterEntry }): ReactNode {
  const { t } = useTranslation()
  const { job } = props.details
  if (job === undefined) return null
  if (job === null) {
    const why = whyMissing(props.details, 'job')
    if (why === 'hidden') return null
    if (why) return <Missing why={why} />
    return <span className='text-[15px] font-medium text-text-3'>{t('monitoring.noJob')}</span>
  }
  return (
    <>
      <span className='flex min-w-0 items-baseline gap-[9px]'>
        <span className='flex-none font-mono text-[12.5px] text-text-3'>{job.code}</span>
        <span className='min-w-0 truncate text-[15px] font-semibold'>
          {job.productName ?? job.productCode}
        </span>
      </span>
      <Figures details={props.details} />
    </>
  )
}

function Change(props: { current: number; previous: WorkCenterEntry['oeePrevious'] }): ReactNode {
  const { t, i18n } = useTranslation()
  const { previous } = props
  if (!previous || previous.status !== 'ok') return null
  const points = changeInPoints(props.current, previous.oee)
  const shown = formatPoints(points, i18n.language)
  // The direction is drawn as an arrow and a sign, never by colour alone
  const direction = points < 0 ? 'lower' : points > 0 ? 'higher' : 'unchanged'
  return (
    <span
      title={
        direction === 'unchanged'
          ? t('overview.unchanged')
          : t(`overview.${direction}`, { points: shown })
      }
      className={cn(
        'inline-flex items-center gap-1 text-xs font-semibold',
        direction === 'lower' && 'text-state-unplanned-fg',
        direction === 'higher' && 'text-state-running-fg',
        direction === 'unchanged' && 'text-text-3',
      )}
    >
      {direction !== 'unchanged' && (
        <i aria-hidden='true' className='text-[9px] not-italic'>
          {direction === 'lower' ? '▼' : '▲'}
        </i>
      )}
      <span>
        {t('overview.rows.points', {
          sign: direction === 'lower' ? '−' : direction === 'higher' ? '+' : '',
          points: shown,
        })}
      </span>
    </span>
  )
}

function Oee(props: { details: WorkCenterEntry }): ReactNode {
  const { t, i18n } = useTranslation()
  const { oee } = props.details
  if (oee === undefined) return null
  if (oee === null) {
    const why = whyMissing(props.details, 'oee')
    if (why === 'hidden') return null
    return why ? <Missing why={why} /> : <span className='text-text-3'>–</span>
  }
  if (oee.status === 'no_context') return <Missing why='no_context' />
  if (oee.status === 'not_calculable') {
    return <span className='text-text-3'>{t('monitoring.notCalculable')}</span>
  }
  const whole = new Intl.NumberFormat(i18n.language, {
    style: 'percent',
    maximumFractionDigits: 0,
  })
  return (
    <>
      <span className='flex items-baseline gap-2.5 whitespace-nowrap'>
        <span className='text-[21px] leading-[1.15] font-semibold'>
          {formatPercent(oee.oee, i18n.language)}
        </span>
        <Change current={oee.oee} previous={props.details.oeePrevious} />
      </span>
      <span className='mt-1 flex gap-2.5'>
        {FACTORS.map(factor => (
          <span
            key={factor.key}
            title={`${t(`overview.${factor.key}`)} ${formatPercent(oee[factor.key], i18n.language)}`}
            className='flex min-w-0 flex-1 flex-col gap-1'
          >
            <span className='flex items-baseline gap-1 text-xs font-semibold whitespace-nowrap'>
              <b className='font-semibold text-text-3'>{t(`overview.rows.factor.${factor.key}`)}</b>
              {whole.format(oee[factor.key])}
            </span>
            <span aria-hidden='true' className='block h-1 rounded-sm bg-line-2'>
              <i
                className={cn('block h-full rounded-sm bg-linear-to-r', factor.fill)}
                style={{ width: `${clamp(oee[factor.key]) * 100}%` }}
              />
            </span>
          </span>
        ))}
      </span>
    </>
  )
}

function Operators(props: { details: WorkCenterEntry }): ReactNode {
  const { t } = useTranslation()
  const { operators } = props.details
  if (operators === undefined) return null
  if (operators === null) {
    const why = whyMissing(props.details, 'operators')
    return why && why !== 'hidden' ? <Missing why={why} /> : null
  }
  if (operators.length === 0) {
    return (
      <span className='flex items-center gap-[11px]'>
        <span
          aria-hidden='true'
          className='size-8 flex-none rounded-full border-[1.5px] border-dashed border-border'
        />
        <span className='text-[13px] text-text-3'>{t('overview.rows.noOperator')}</span>
      </span>
    )
  }
  const [first] = operators
  return (
    <span className='flex min-w-0 items-center gap-[11px]'>
      <span className='flex flex-none -space-x-1.5'>
        {operators.slice(0, 3).map(operator => (
          <span
            key={operator.operatorId}
            title={operator.name ?? undefined}
            className='flex size-8 items-center justify-center rounded-full bg-avatar text-xs font-semibold text-avatar-text shadow-[0_0_0_2px_var(--color-surface)]'
          >
            {initials(operator.name)}
          </span>
        ))}
      </span>
      <span className='flex min-w-0 flex-col gap-px'>
        <span className='truncate text-[13.5px] font-semibold'>{first?.name}</span>
        {operators.length > 1 && (
          <span className='text-xs text-text-3'>
            {t('overview.rows.moreOperators', { count: operators.length - 1 })}
          </span>
        )}
      </span>
    </span>
  )
}

function Timeline(props: { name: string; details: WorkCenterEntry }): ReactNode {
  const { timeline, shift } = props.details
  if (!timeline) {
    // No current shift has no bar; a bar that failed says so
    return timeline === null && whyMissing(props.details, 'timeline') === 'unavailable' ? (
      <span className='mt-1 text-xs'>
        <Missing why='unavailable' />
      </span>
    ) : null
  }
  return <TimelineBar name={props.name} shift={shift} timeline={timeline} />
}

// The row's name, state and duration as one accessible name; the duration ticks in its own leaf
function RowLabel(props: { id: string; name: string; state: WorkCenterEntry['state'] }): ReactNode {
  const { t } = useTranslation()
  const { state } = props
  if (!state) {
    return (
      <span id={props.id} hidden>
        {props.name}
      </span>
    )
  }
  const stateText = t(stateLabelKey(state.value))
  return (
    <span id={props.id} hidden>
      {state.since ? (
        <>
          {`${props.name}, ${t('overview.rows.stateFor', { state: stateText })} `}
          <Elapsed since={state.since} />
        </>
      ) : (
        `${props.name}, ${stateText}`
      )}
    </span>
  )
}

const Row = memo(function Row(props: {
  entry: WorkCenterEntry
  details: WorkCenterEntry | undefined
  status: Status
  include: readonly Section[]
}): ReactNode {
  const labelId = useId()
  const { entry, details, include } = props
  const { state } = entry
  const name = entry.name ?? entry.code ?? ''
  const columns = (['job', 'oee', 'operators'] as const).filter(section =>
    include.includes(section),
  )
  let cells: ReactNode
  if (!details && props.status === 'failed' && columns.length > 0) {
    cells = (
      <div className={cn(CELL, 'col-span-3')}>
        <Missing why='unavailable' />
      </div>
    )
  } else {
    const cell = (section: 'job' | 'oee' | 'operators') => {
      if (!include.includes(section)) return null
      if (!details) return props.status === 'loading' ? <Lines /> : null
      if (section === 'job') return <Job details={details} />
      if (section === 'oee') return <Oee details={details} />
      return <Operators details={details} />
    }
    cells = (
      <>
        <div className={cn(CELL, !include.includes('job') && 'border-transparent')}>
          {cell('job')}
        </div>
        <div className={cn(CELL, !include.includes('oee') && 'border-transparent')}>
          {cell('oee')}
        </div>
        <div className={cn(CELL, !include.includes('operators') && 'border-transparent')}>
          {cell('operators')}
        </div>
      </>
    )
  }
  return (
    <li
      aria-labelledby={labelId}
      className={cn(
        GRID,
        'rounded-[14px] border px-[18px] py-3.5 shadow-[0_10px_22px_-18px_rgba(30,60,120,.35)]',
        state?.value === 'unplanned_stop'
          ? 'border-state-unplanned-bg bg-state-unplanned-bg/40'
          : 'border-line bg-surface',
      )}
    >
      <RowLabel id={labelId} name={name} state={state} />
      <Shape tone={state ? pillState(state.value) : null} />
      <div className='flex min-w-0 flex-col gap-[3px]'>
        <span className='truncate text-[19px] leading-[1.2] font-semibold'>{name}</span>
        <span className='flex items-center gap-[7px] text-[13px] whitespace-nowrap text-text-3'>
          {details && include.includes('signal') && <Signal value={details.signal} />}
          {entry.name && entry.code && (
            <span className='font-mono text-[12.5px]'>{entry.code}</span>
          )}
          {state?.since && (
            <span className='tabular-nums'>
              · <Elapsed since={state.since} />
            </span>
          )}
        </span>
        {include.includes('timeline') &&
          (details ? (
            <Timeline name={name} details={details} />
          ) : props.status === 'loading' ? (
            <Skeleton className='mt-[9px] h-3 w-full' />
          ) : null)}
      </div>
      {cells}
    </li>
  )
})

// At most eight rows in urgency order from request 1; each row's details come from request 2,
// whose key is the set of the eight ids, looked up by id: its answer's order is not the rows'
export function WorkCenterRows(props: { entries: readonly WorkCenterEntry[] }): ReactNode {
  const { t, i18n } = useTranslation()
  const { api, queryClient } = useAppCore()
  const can = useCan()
  const include = permittedSections(can, WANTED)
  const now = useServerNow()
  const titleId = useId()
  const urgent = mostUrgent(props.entries, now, MAX_ROWS)
  const ids = urgent.map(entry => entry.workCenterId)
  const query = useQuery({
    ...overviewRowsOptions(api, queryClient, ids, include),
    enabled: ids.length > 0 && include.length > 0,
    placeholderData: keepPreviousData,
  })
  const details = new Map((query.data?.data ?? []).map(entry => [entry.workCenterId, entry]))
  const status: Status = query.isError
    ? 'failed'
    : query.isPending || query.isFetching
      ? 'loading'
      : 'ready'
  const shown = urgent.flatMap(entry => {
    const found = details.get(entry.workCenterId)
    return found ? [found] : []
  })
  const withBars = shown.filter(entry => Array.isArray(entry.timeline))
  const shifts = withBars.flatMap(entry => (entry.shift ? [entry.shift] : []))
  const total = props.entries.length
  const count = (value: number) => formatQuantity(value, i18n.language)

  return (
    <section className='flex flex-col gap-3.5'>
      <h2 id={titleId} className='px-1 font-display text-2xl leading-tight font-semibold'>
        {t('overview.workCenters')}
      </h2>
      <div className='overflow-x-auto rounded-[18px] border border-line bg-surface-2 px-2.5 pt-1.5 pb-2.5'>
        <div className='flex min-w-[1010px] flex-col gap-2'>
          <div
            aria-hidden='true'
            className={cn(
              GRID,
              'px-[18px] pt-2.5 pb-0.5 text-[13.5px] font-semibold whitespace-nowrap text-text-3',
            )}
          >
            <span className='col-span-2'>{t('overview.rows.workCenter')}</span>
            <span className='pl-[19px]'>{include.includes('job') && t('overview.rows.job')}</span>
            <span className='pl-[19px]'>{include.includes('oee') && t('overview.rows.oee')}</span>
            <span className='pl-[19px]'>
              {include.includes('operators') && t('overview.rows.operators')}
            </span>
          </div>
          <ul aria-labelledby={titleId} className='flex flex-col gap-2'>
            {urgent.map(entry => (
              <Row
                key={entry.workCenterId}
                entry={entry}
                details={details.get(entry.workCenterId)}
                status={status}
                include={include}
              />
            ))}
          </ul>
          {query.isError && (
            <div
              role='alert'
              className='flex flex-wrap items-center gap-x-4 gap-y-2 px-[18px] pt-1 text-[13.5px] text-text-2'
            >
              <span>{t('overview.rows.detailsFailed')}</span>
              <Button type='button' size='sm' onClick={() => void query.refetch()}>
                {t('common.tryAgain')}
              </Button>
            </div>
          )}
          {total > MAX_ROWS && (
            <div className='flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-[18px] pt-2 pb-1 text-[13.5px]'>
              <span className='text-text-3'>
                {t('overview.rows.showing', { shown: count(urgent.length), total: count(total) })}
              </span>
              <Link
                to='/live-floor'
                className='inline-flex items-center gap-1.5 font-semibold text-accent-hover'
              >
                {t('overview.rows.viewAll', { total: count(total) })}
                <ChevronRightIcon aria-hidden='true' className='size-4' />
              </Link>
            </div>
          )}
        </div>
      </div>
      {include.includes('timeline') && withBars.length > 0 && <TimelineLegend shifts={shifts} />}
    </section>
  )
}
