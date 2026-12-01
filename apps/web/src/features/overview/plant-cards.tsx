import { useConnection, useSession } from '@mes/frontend/core'
import type { PlantAnswer } from '@mes/frontend/data/performance/monitoring-types'
import { biggestLoss, changeInPoints } from '@mes/frontend/domain'
import { formatInstant } from '@mes/frontend/time'
import { Button } from '@mes/ui/components/button'
import { Skeleton } from '@mes/ui/components/skeleton'
import { StatePill } from '@mes/ui/components/state-pill'
import { cn } from '@mes/ui/lib/utils'
import type { UseQueryResult } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { formatPercent, formatPoints } from '../monitoring/format'

type Data = PlantAnswer['data']
type Current = NonNullable<Data['oee']>['current']
type Previous = NonNullable<Data['oee']>['previous']
type Factor = 'availability' | 'productivity' | 'quality'

const CARD = 'flex flex-col gap-3 rounded-lg border border-line bg-surface p-4'
const GRID =
  'grid grid-cols-3 gap-4 min-[1100px]:grid-cols-[minmax(0,1.45fr)_repeat(3,minmax(0,1fr))_minmax(0,2.15fr)]'
// The four OEE cards give way to one that spans them
const SPAN_OEE = 'col-span-3 min-[1100px]:col-span-4'

const FACTORS: Record<Factor, { ring: string; track: string; dot: string }> = {
  availability: {
    ring: 'stroke-oee-availability',
    track: 'stroke-oee-availability/15',
    dot: 'bg-oee-availability',
  },
  productivity: {
    ring: 'stroke-oee-productivity',
    track: 'stroke-oee-productivity/15',
    dot: 'bg-oee-productivity',
  },
  quality: {
    ring: 'stroke-oee-quality',
    track: 'stroke-oee-quality/15',
    dot: 'bg-oee-quality',
  },
}

const FACTOR_ORDER: Factor[] = ['availability', 'productivity', 'quality']

const RADIUS = 50
const CIRCUMFERENCE = 2 * Math.PI * RADIUS

const clamp = (ratio: number) => Math.min(1, Math.max(0, ratio))

// The direction is drawn as an arrow, never by colour alone
function useChange() {
  const { t, i18n } = useTranslation()
  return (current: number | null, previous: number | null) => {
    if (current === null || previous === null) return null
    const points = changeInPoints(current, previous)
    const shown = formatPoints(points, i18n.language)
    if (points === 0) {
      return { arrow: '', shown, tone: 'neutral', text: t('overview.unchanged') } as const
    }
    return points < 0
      ? ({
          arrow: '▼',
          shown,
          tone: 'lower',
          text: t('overview.lower', { points: shown }),
        } as const)
      : ({
          arrow: '▲',
          shown,
          tone: 'higher',
          text: t('overview.higher', { points: shown }),
        } as const)
  }
}

const TONE = {
  lower: 'bg-state-unplanned-bg text-state-unplanned-fg',
  higher: 'bg-state-running-bg text-state-running-fg',
  neutral: 'bg-state-idle-bg text-state-idle-fg',
} as const

function Ring(props: { factor: Factor; current: Current; previous: Previous }) {
  const { t, i18n } = useTranslation()
  const change = useChange()
  const { factor } = props
  const value = props.current[factor]
  const previous = props.previous
  const diff = previous?.status === 'ok' ? change(value, previous[factor]) : null
  const shown = value === null ? '—' : formatPercent(value, i18n.language)
  const name = t(`overview.${factor}`)
  const label = diff
    ? t('overview.factorLabelChange', { factor: name, value: shown, change: diff.text })
    : t('overview.factorLabel', {
        factor: name,
        value: value === null ? t('overview.notMeasured') : shown,
      })
  return (
    <section aria-label={label} className={CARD}>
      <h2 className='text-[15px] font-semibold'>{name}</h2>
      <div className='relative mx-auto size-29'>
        <svg viewBox='0 0 116 116' className='size-full -rotate-90' aria-hidden='true'>
          <circle
            cx='58'
            cy='58'
            r={RADIUS}
            fill='none'
            strokeWidth='11'
            className={FACTORS[factor].track}
          />
          <circle
            cx='58'
            cy='58'
            r={RADIUS}
            fill='none'
            strokeWidth='11'
            strokeLinecap='round'
            strokeDasharray={`${clamp(value ?? 0) * CIRCUMFERENCE} ${CIRCUMFERENCE}`}
            className={FACTORS[factor].ring}
          />
        </svg>
        <span className='absolute inset-0 flex items-center justify-center text-xl font-semibold'>
          {shown}
        </span>
      </div>
      {value === null && (
        <span className='mt-auto self-center text-[12.5px] text-text-3'>
          {t('overview.notMeasured')}
        </span>
      )}
      {diff && (
        <span
          title={diff.text}
          className={cn(
            'mt-auto self-center rounded-xl px-2.5 py-0.5 text-[12.5px] font-medium',
            TONE[diff.tone],
          )}
        >
          <span className='font-semibold'>
            {diff.arrow}
            {diff.shown}
          </span>{' '}
          {t('overview.vsPrevious')}
        </span>
      )}
    </section>
  )
}

function LiveTip(props: { ratio: number }): ReactNode {
  const connection = useConnection()
  if (connection.status !== 'live') return null
  return (
    <span
      aria-hidden='true'
      data-slot='live-tip'
      className='absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2'
      style={{ left: `${clamp(props.ratio) * 100}%` }}
    >
      <span className='absolute inset-0 animate-ping rounded-full bg-accent opacity-60 motion-reduce:animate-none' />
      <span className='absolute inset-[3px] rounded-full bg-accent' />
    </span>
  )
}

function OeeCard(props: {
  oee: NonNullable<Data['oee']>
  leftOut: number
  noStandard: number
}): ReactNode {
  const { t, i18n } = useTranslation()
  const { plantTimezone } = useSession()
  const change = useChange()
  const { current, previous } = props.oee
  const before = previous?.status === 'ok' ? previous : null
  const diff = before ? change(current.oee, before.oee) : null
  const loss = biggestLoss(current)
  return (
    <section
      aria-label={t('overview.oee')}
      className={cn(CARD, 'gap-3 border-accent-line bg-accent-bg/40')}
    >
      <div className='flex items-center justify-between gap-2'>
        <h2 className='text-[15px] font-semibold'>{t('overview.oee')}</h2>
        <span className='text-xs whitespace-nowrap text-text-3'>
          {t('overview.updated', {
            time: formatInstant(current.asOf, {
              timeZone: plantTimezone ?? 'UTC',
              locale: i18n.language,
              style: 'time',
            }),
          })}
        </span>
      </div>
      <div className='font-display text-[46px] leading-none font-bold'>
        {current.oee === null ? '—' : formatPercent(current.oee, i18n.language)}
      </div>
      <div className='flex flex-col gap-1.5'>
        <div className='relative'>
          <div className='h-2.5 overflow-hidden rounded-full bg-line-2'>
            <div
              className='h-full rounded-full bg-accent'
              style={{ width: `${clamp(current.oee ?? 0) * 100}%` }}
            />
          </div>
          {current.oee !== null && <LiveTip ratio={current.oee} />}
        </div>
        <div className='text-[13px] text-text-2'>
          {t('overview.plantOee')}
          {current.oee === null && ` · ${t('overview.notMeasured')}`}
        </div>
      </div>
      <div className='mt-auto flex flex-col border-t border-accent-line pt-1.5 text-[13px]'>
        {before && (
          <div className='flex min-h-6.5 items-center justify-between gap-2'>
            <span className='text-text-2'>{t('overview.previousShift')}</span>
            <span>
              <span className='font-semibold'>
                {before.oee === null ? '—' : formatPercent(before.oee, i18n.language)}
              </span>
              {diff && (
                <>
                  {' '}
                  <span
                    title={diff.text}
                    className={cn(
                      'rounded-xl px-1.5 py-0.5 text-xs font-semibold',
                      TONE[diff.tone],
                    )}
                  >
                    {diff.arrow}
                    {diff.shown}
                  </span>
                </>
              )}
            </span>
          </div>
        )}
        {loss && (
          <div className='flex min-h-6.5 items-center justify-between gap-2'>
            <span className='text-text-2'>{t('overview.biggestLoss')}</span>
            <span className='flex items-center gap-1.5 font-semibold'>
              <i aria-hidden='true' className={cn('size-2.5 rounded-full', FACTORS[loss].dot)} />
              {t(`overview.${loss}`)}
            </span>
          </div>
        )}
      </div>
      {props.leftOut > 0 && (
        <p className='text-[13px] font-medium text-state-planned-fg'>
          {t('overview.leftOut', { count: props.leftOut })}
        </p>
      )}
      {props.noStandard > 0 && (
        <p className='text-[13px] text-text-3'>
          {t('overview.withoutStandard', { count: props.noStandard })}
        </p>
      )}
    </section>
  )
}

function NoContextCard(): ReactNode {
  const { t } = useTranslation()
  return (
    <section aria-label={t('overview.noContextTitle')} className={cn(CARD, SPAN_OEE, 'gap-2.5')}>
      <h2 className='text-[15px] font-semibold'>{t('overview.oee')}</h2>
      <span className='self-start'>
        <StatePill state='idle'>{t('monitoring.noContext')}</StatePill>
      </span>
      <p className='max-w-xl text-[13px] text-text-2'>{t('overview.noContextText')}</p>
    </section>
  )
}

function CouldNotLoadCard(props: {
  title: string
  className?: string
  onRetry: () => void
}): ReactNode {
  const { t } = useTranslation()
  return (
    <section aria-label={props.title} className={cn(CARD, props.className, 'items-start')}>
      <h2 className='text-[15px] font-semibold'>{props.title}</h2>
      <Button type='button' size='sm' onClick={props.onRetry}>
        {t('overview.retry')}
      </Button>
    </section>
  )
}

const BAR: Record<'running' | 'unplanned_stop' | 'planned_stop' | 'idle', string> = {
  running: 'bg-state-running',
  unplanned_stop: 'bg-state-unplanned',
  planned_stop: 'bg-state-planned',
  idle: 'bg-state-idle',
}

function WorkCentersCard(props: {
  states: NonNullable<Data['states']>
  openStopsAnchor: boolean
}): ReactNode {
  const { t, i18n } = useTranslation()
  const { states } = props
  const count = (value: number) => new Intl.NumberFormat(i18n.language).format(value)
  const parts = (['running', 'unplanned_stop', 'planned_stop', 'idle'] as const).filter(
    key => states[key] > 0,
  )
  return (
    <section aria-label={t('overview.workCenters')} className={CARD}>
      <div className='flex items-center justify-between gap-2'>
        <h2 className='text-[15px] font-semibold'>{t('overview.workCenters')}</h2>
        {props.openStopsAnchor && (
          <a
            className='text-[13px] font-medium whitespace-nowrap text-accent-hover'
            href='#open-stops'
          >
            {t('overview.seeOpenStops')}
          </a>
        )}
      </div>
      <div className='font-display text-[28px] leading-none font-bold'>
        {t('overview.runningOf', { running: count(states.running), total: count(states.total) })}
      </div>
      <div
        role='img'
        aria-label={t('overview.stateBar', {
          running: states.running,
          unplanned: states.unplanned_stop,
          planned: states.planned_stop,
          idle: states.idle,
        })}
        className='flex h-3 gap-0.5 overflow-hidden rounded-md'
      >
        {parts.map(key => (
          <i key={key} className={cn('block', BAR[key])} style={{ flex: states[key] }} />
        ))}
      </div>
      <div className='mt-auto grid grid-cols-2 gap-x-6 text-[13px]'>
        <div className='flex flex-col gap-1.5'>
          <Count state='running' label={t('monitoring.state.running')} value={states.running} />
          <Count
            state='planned'
            label={t('monitoring.state.planned_stop')}
            value={states.planned_stop}
          />
        </div>
        <div className='flex flex-col gap-1.5 border-l border-line-2 pl-6'>
          <Count
            state='unplanned'
            label={t('monitoring.state.unplanned_stop')}
            value={states.unplanned_stop}
          />
          <Count state='idle' label={t('monitoring.state.idle')} value={states.idle} />
        </div>
      </div>
      {states.overrunPlannedStops > 0 && (
        <p className='text-[13px] font-medium text-state-unplanned-fg'>
          {t('overview.overrunning', { count: states.overrunPlannedStops })}
        </p>
      )}
    </section>
  )
}

function Count(props: {
  state: 'running' | 'unplanned' | 'planned' | 'idle'
  label: string
  value: number
}): ReactNode {
  return (
    <span className='flex items-center justify-between gap-2'>
      <StatePill state={props.state}>{props.label}</StatePill>
      <span className='font-semibold'>{props.value}</span>
    </span>
  )
}

function SkeletonCards(): ReactNode {
  const { t } = useTranslation()
  return (
    <output aria-label={t('overview.loading')} className={GRID}>
      {[0, 1, 2, 3, 4].map(placeholder => (
        <div key={placeholder} className={CARD}>
          <Skeleton className='h-4 w-1/2' />
          <Skeleton className='h-9 w-2/3' />
          <Skeleton className='h-3 w-full' />
        </div>
      ))}
    </output>
  )
}

export function PlantCards(props: {
  query: UseQueryResult<PlantAnswer, unknown>
  openStopsAnchor: boolean
}): ReactNode {
  const { t } = useTranslation()
  const { query } = props
  const retry = () => void query.refetch()
  if (!query.data) {
    if (!query.isError) return <SkeletonCards />
    return (
      <div className={GRID}>
        <CouldNotLoadCard
          title={t('overview.oeeCouldNotLoad')}
          className={SPAN_OEE}
          onRetry={retry}
        />
        <CouldNotLoadCard title={t('overview.workCentersCouldNotLoad')} onRetry={retry} />
      </div>
    )
  }
  const { oee, states, errors } = query.data.data
  const oeeErrors = errors.filter(error => error.part === 'oee')
  const idsOf = (wanted: (code: string) => boolean) =>
    new Set(
      oeeErrors.filter(error => wanted(error.code)).flatMap(error => error.workCenterIds ?? []),
    ).size
  const NO_STANDARD = 'monitoring.productivity_not_calculable'
  const leftOut = idsOf(code => code !== NO_STANDARD)
  const noStandard = idsOf(code => code === NO_STANDARD)
  return (
    <div className={GRID}>
      {oee === null ? (
        <CouldNotLoadCard
          title={t('overview.oeeCouldNotLoad')}
          className={SPAN_OEE}
          onRetry={retry}
        />
      ) : oee.current.status === 'no_context' ? (
        <NoContextCard />
      ) : (
        <>
          <OeeCard oee={oee} leftOut={leftOut} noStandard={noStandard} />
          {FACTOR_ORDER.map(factor => (
            <Ring key={factor} factor={factor} current={oee.current} previous={oee.previous} />
          ))}
        </>
      )}
      {states === null ? (
        <CouldNotLoadCard title={t('overview.workCentersCouldNotLoad')} onRetry={retry} />
      ) : (
        <WorkCentersCard states={states} openStopsAnchor={props.openStopsAnchor} />
      )}
    </div>
  )
}
