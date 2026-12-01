import { toApiError } from '@mes/api-client'
import { useAppCore, useRefreshAfterAnswer, useSession } from '@mes/frontend/core'
import {
  MONITORING_REFRESH_MS,
  PRODUCTION_RANGES,
  type ProductionRange,
  productionOptions,
} from '@mes/frontend/data/performance/monitoring'
import type {
  ProductionAnswer,
  ProductionSeries,
} from '@mes/frontend/data/performance/monitoring-types'
import { cumulative, defaultUnit } from '@mes/frontend/domain'
import { formatInstant } from '@mes/frontend/time'
import { Button } from '@mes/ui/components/button'
import { Skeleton } from '@mes/ui/components/skeleton'
import { cn } from '@mes/ui/lib/utils'
import { useQuery } from '@tanstack/react-query'
import { RefreshCwIcon, TrendingUpIcon } from 'lucide-react'
import { Component, lazy, type ReactNode, Suspense, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiErrorMessage, PageError } from '../../components/page-state'
import { readPrefs, writePrefs } from '../../prefs'
import { useServerNow } from '../monitoring/elapsed'
import { formatPercent, formatQuantity } from '../monitoring/format'
import type { ChartLine, ChartModel } from './production-chart-canvas'

// ECharts comes in its own chunk, asked for as the chart mounts, beside the chart's read
const loadCanvas = () => import('./production-chart-canvas')
const ProductionChartCanvas = lazy(loadCanvas)

// A chunk that cannot be fetched (a tab opened before an upgrade asks for one the server no longer
// has) or a canvas that throws fails here, not the Overview around it. A rejected lazy stays
// rejected, so a retry mounts a new one.
class CanvasBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}

type Data = ProductionAnswer['data']
type Range = NonNullable<Data['range']>

const HOUR_MS = 3_600_000
const CHART_HEIGHT = 'h-65'
// The canvas's line colours, as the chart draws them
const GOOD = '#2563EB'
const PLAN = '#94A3B8'

const isLong = (range: ProductionRange) => range === 'last7Days' || range === 'last30Days'
const unitKey = (series: ProductionSeries) => series.uom ?? ''

function storedUnit(userId: string): string | undefined {
  try {
    return readPrefs(localStorage, userId).chartUnit
  } catch {
    return undefined
  }
}

function storeUnit(userId: string, chartUnit: string) {
  try {
    writePrefs(localStorage, userId, { chartUnit })
  } catch {
    // the choice lasts for this page when the device keeps nothing
  }
}

// The stored unit while the answer has it, else the one with the most planned time
function drawnSeries(
  series: readonly ProductionSeries[],
  chosen: string | undefined,
): ProductionSeries | undefined {
  const fallback = defaultUnit(series)
  return (
    series.find(item => unitKey(item) === chosen) ??
    series.find(item => item.uom === fallback) ??
    series[0]
  )
}

function useFormat() {
  const { t, i18n } = useTranslation()
  const { plantTimezone } = useSession()
  const timeZone = plantTimezone ?? 'UTC'
  const language = i18n.language
  return {
    t,
    language,
    timeZone,
    quantity: (value: number) => formatQuantity(value, language),
    // "−660" or "+120": the sign is always written
    signed: (value: number) =>
      value < 0
        ? `−${formatQuantity(-value, language)}`
        : `${value > 0 ? '+' : ''}${formatQuantity(value, language)}`,
    time: (instant: string | number) =>
      formatInstant(new Date(instant).toISOString(), { timeZone, locale: language, style: 'time' }),
    date: (instant: string, options: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat(language, { ...options, timeZone }).format(new Date(instant)),
  }
}

type Format = ReturnType<typeof useFormat>

function subtitle(range: ProductionRange, answer: Range | null, f: Format): string {
  const base =
    range === 'last7Days'
      ? f.t('overview.chart.eachShift')
      : range === 'last30Days'
        ? f.t('overview.chart.eachDay')
        : f.t('overview.chart.cumulative')
  if (!answer) return base
  const period =
    range === 'currentShift'
      ? `${f.time(answer.from)}–${endTime(answer.end, f)}`
      : range === 'today'
        ? f.t('overview.chart.wholeDay', {
            date: f.date(answer.from, { weekday: 'long', month: 'long', day: 'numeric' }),
          })
        : new Intl.DateTimeFormat(f.language, {
            day: 'numeric',
            month: 'long',
            timeZone: f.timeZone,
          }).formatRange(new Date(answer.from), new Date(answer.to))
  return `${base} · ${period}`
}

// A period that ends at midnight ends at 24:00, not at 00:00 (times are written h23)
function endTime(instant: string | number, f: Format): string {
  const shown = f.time(instant)
  return shown === '00:00' ? '24:00' : shown
}

function chartModel(range: ProductionRange, answer: Range, series: ProductionSeries, f: Format) {
  const { t } = f
  const { buckets, totals } = series
  const from = Date.parse(answer.from)
  const now = Date.parse(answer.to)
  const end = Date.parse(answer.end)
  const lines: ChartLine[] = []
  let x: ChartModel['x']
  let nowLine: ChartModel['now'] = null

  if (range === 'currentShift' || range === 'today') {
    const at = buckets.map(bucket => Date.parse(bucket.to))
    const good = cumulative(buckets.map(bucket => bucket.good))
    const plan = cumulative(buckets.map(bucket => bucket.plan))
    const goodNow = good.at(-1) ?? 0
    const planNow = plan.at(-1) ?? 0
    lines.push(
      {
        id: 'good',
        name: t('overview.chart.good'),
        kind: 'good',
        points: [[from, 0], ...at.map((ms, index) => [ms, good[index] ?? 0] as const)],
      },
      {
        id: 'plan',
        name: t('overview.chart.plan'),
        kind: 'plan',
        points: [[from, 0], ...at.map((ms, index) => [ms, plan[index] ?? 0] as const)],
      },
    )
    const { planAtEnd, forecastAtEnd } = totals
    if (range === 'currentShift' && planAtEnd !== null) {
      lines.push({
        id: 'planAhead',
        name: t('overview.chart.planAhead'),
        kind: 'planAhead',
        points: [
          [now, planNow],
          [end, planAtEnd],
        ],
        endLabel: {
          title: t('overview.chart.target').toLocaleUpperCase(f.language),
          value: f.quantity(planAtEnd),
          place: forecastAtEnd !== null && forecastAtEnd > planAtEnd ? 'below' : 'above',
        },
      })
    }
    if (range === 'currentShift' && forecastAtEnd !== null) {
      lines.push({
        id: 'forecast',
        name: t('overview.chart.forecastEnd'),
        kind: 'forecast',
        points: [
          [now, goodNow],
          [end, forecastAtEnd],
        ],
        endLabel: {
          title: t('overview.chart.forecastEnd').toLocaleUpperCase(f.language),
          value: f.quantity(forecastAtEnd),
          place: planAtEnd !== null && forecastAtEnd > planAtEnd ? 'above' : 'below',
        },
      })
    }
    // About eight labels: every hour of an 8 h shift, every 3 h of a day
    const hours = Math.max(1, Math.ceil((end - from) / HOUR_MS / 8))
    x = { kind: 'time', from, end, tickMs: hours * HOUR_MS }
    nowLine = { at: now, label: t('overview.chart.now', { time: f.time(now) }) }
  } else {
    // A period still running at the answer's now is drawn hollow
    const running = buckets.flatMap((bucket, index) =>
      Date.parse(bucket.from) < now && now <= Date.parse(bucket.to) ? [index] : [],
    )
    x = {
      kind: 'category',
      labels: buckets.map(bucket =>
        range === 'last7Days' && bucket.label
          ? bucket.label
          : f.date(bucket.from, { day: 'numeric', month: 'short' }),
      ),
    }
    lines.push(
      {
        id: 'good',
        name: t('overview.chart.good'),
        kind: 'good',
        points: buckets.map((bucket, index) => [index, bucket.good] as const),
        running,
      },
      {
        id: 'plan',
        name: t('overview.chart.plan'),
        kind: 'plan',
        points: buckets.map((bucket, index) => [index, bucket.plan] as const),
      },
    )
  }

  const model: ChartModel = {
    label: `${subtitle(range, answer, f)}. ${t('overview.chart.summary', {
      good: f.quantity(totals.good),
      plan: f.quantity(totals.plan),
    })}`,
    x,
    lines,
    now: nowLine,
    formatTime: ms => (ms >= end ? endTime(ms, f) : f.time(ms)),
    formatValue: f.quantity,
  }
  return model
}

function Segmented<T extends string>(props: {
  label: string
  options: readonly { value: T; text: string }[]
  value: T | undefined
  onChange: (value: T) => void
}): ReactNode {
  return (
    <fieldset
      aria-label={props.label}
      className='inline-flex overflow-hidden rounded-control border border-[#aeb7c4] bg-surface'
    >
      {props.options.map(option => {
        const on = option.value === props.value
        return (
          <button
            key={option.value}
            type='button'
            aria-pressed={on}
            onClick={() => props.onChange(option.value)}
            className={cn(
              'h-8.5 border-l border-line px-3 text-[13px] whitespace-nowrap outline-none first:border-l-0 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset',
              on
                ? 'bg-accent-bg font-semibold text-accent-hover shadow-[inset_0_-2px_0_var(--color-accent)]'
                : 'font-medium text-text-2 hover:bg-surface-2',
            )}
          >
            {option.text}
          </button>
        )
      })}
    </fieldset>
  )
}

function Figure(props: {
  label: string
  value: ReactNode
  note?: ReactNode
  extra?: ReactNode
  tone?: 'good'
}): ReactNode {
  return (
    <div className='flex flex-col gap-0.5'>
      <span className='text-[11.5px] font-semibold tracking-[0.08em] text-text-3 uppercase'>
        {props.label}
      </span>
      <span className='flex items-baseline gap-2.5'>
        <span
          className={cn(
            'font-display text-2xl leading-[1.1] font-semibold',
            props.tone === 'good' ? 'text-[#2563EB]' : 'text-text',
          )}
        >
          {props.value}
        </span>
        {props.extra}
      </span>
      {props.note !== undefined && <span className='text-[12.5px] text-text-3'>{props.note}</span>}
    </div>
  )
}

const FIGURES = 'flex flex-wrap gap-x-10 gap-y-3.5 pl-14'

function Totals(props: {
  range: ProductionRange
  answer: Range
  series: ProductionSeries
  f: Format
}): ReactNode {
  const { range, series, f } = props
  const { t } = f
  const { good, plan, scrap, planAtEnd, forecastAtEnd } = series.totals
  const count = series.buckets.length
  const soFar =
    range === 'currentShift'
      ? t('overview.chart.soFarShift')
      : range === 'today'
        ? t('overview.chart.soFarToday')
        : range === 'last7Days'
          ? t('overview.chart.inShifts', { count })
          : t('overview.chart.inDays', { count })
  const toTarget =
    forecastAtEnd === null || planAtEnd === null
      ? undefined
      : forecastAtEnd < planAtEnd
        ? t('overview.chart.belowTarget', { quantity: f.quantity(planAtEnd - forecastAtEnd) })
        : forecastAtEnd > planAtEnd
          ? t('overview.chart.aboveTarget', { quantity: f.quantity(forecastAtEnd - planAtEnd) })
          : t('overview.chart.onTarget')
  return (
    <div className={FIGURES}>
      <Figure
        label={t('overview.chart.produced')}
        value={f.quantity(good)}
        tone='good'
        note={soFar}
        extra={
          scrap > 0 && (
            <span className='text-[13px] font-semibold text-state-unplanned-fg'>
              {t('overview.chart.scrap', { quantity: f.quantity(scrap) })}
            </span>
          )
        }
      />
      <Figure
        label={t('overview.chart.planToNow')}
        value={f.quantity(plan)}
        note={
          isLong(range) ? undefined : t('overview.chart.asOf', { time: f.time(props.answer.to) })
        }
      />
      <Figure
        label={t('overview.chart.againstPlan')}
        value={t('overview.chart.units', { quantity: f.signed(good - plan) })}
        note={
          plan > 0
            ? t('overview.chart.ofPlan', { percent: formatPercent(good / plan, f.language) })
            : undefined
        }
      />
      {range === 'currentShift' && forecastAtEnd !== null && (
        <Figure
          label={t('overview.chart.forecast')}
          value={f.quantity(forecastAtEnd)}
          note={toTarget}
        />
      )}
    </div>
  )
}

function Swatch(props: { kind: 'good' | 'plan' | 'forecast' | 'running'; text: string }) {
  const style =
    props.kind === 'running'
      ? {
          width: 7,
          height: 7,
          borderRadius: '50%',
          border: `2px solid ${GOOD}`,
          background: '#fff',
        }
      : {
          width: 18,
          height: 0,
          borderTop: `${props.kind === 'good' ? 2.5 : 2}px ${props.kind === 'forecast' ? 'dashed' : 'solid'} ${props.kind === 'plan' ? PLAN : GOOD}`,
        }
  return (
    <span className='inline-flex items-center gap-1.75'>
      <span aria-hidden='true' style={style} />
      <span>{props.text}</span>
    </span>
  )
}

function Calculating(props: { long: boolean }): ReactNode {
  const { t } = useTranslation()
  const now = useServerNow()
  // Mounted as the read starts: a new range mounts a new counter
  const [startedAt] = useState(now)
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000))
  const elapsed = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
  return (
    <output
      aria-label={t('overview.chart.loading')}
      className={cn('relative flex flex-col items-center justify-center gap-1', CHART_HEIGHT)}
    >
      <Skeleton className='absolute inset-0 h-auto rounded-md opacity-70' />
      <span className='relative text-[13.5px] font-medium text-text-2'>
        {t('overview.chart.calculating', { elapsed })}
      </span>
      {props.long && (
        <span className='relative text-[12.5px] text-text-3'>{t('overview.chart.longRange')}</span>
      )}
    </output>
  )
}

function Note(props: { text: string }): ReactNode {
  return (
    <p
      className={cn(
        'flex items-center justify-center rounded-md border border-dashed border-line text-[13.5px] text-text-2',
        CHART_HEIGHT,
      )}
    >
      {props.text}
    </p>
  )
}

function SkeletonFigures(props: { forecast: boolean }): ReactNode {
  const { t } = useTranslation()
  const labels = [
    t('overview.chart.produced'),
    t('overview.chart.planToNow'),
    t('overview.chart.againstPlan'),
    ...(props.forecast ? [t('overview.chart.forecast')] : []),
  ]
  return (
    <div className={FIGURES}>
      {labels.map(label => (
        <Figure key={label} label={label} value={<Skeleton className='mt-1 h-6 w-20' />} />
      ))}
    </div>
  )
}

export function ProductionChart(props: {
  range: ProductionRange
  onRangeChange: (range: ProductionRange) => void
  userId: string
}): ReactNode {
  const f = useFormat()
  const { t } = f
  const { api } = useAppCore()
  const { serverClock } = useSession()
  const { range, userId } = props
  const query = useQuery(productionOptions(api, range))
  useRefreshAfterAnswer(query, MONITORING_REFRESH_MS, !isLong(range))
  const [chosenUnit, setChosenUnit] = useState(() => storedUnit(userId))
  const [canvas, setCanvas] = useState(() => ({ Chart: ProductionChartCanvas, attempt: 0 }))
  useEffect(() => {
    // A failure shows where the chart renders, through its boundary
    loadCanvas().catch(() => {})
  }, [])

  const data = query.data?.data
  const answer = data?.range ?? null
  const series = data?.series ?? []
  const drawn = drawnSeries(series, chosenUnit)
  const leftOut = new Set(data?.errors.flatMap(error => error.workCenterIds) ?? []).size
  const failed = query.isError && !query.isFetching

  const chooseUnit = (unit: string) => {
    setChosenUnit(unit)
    storeUnit(userId, unit)
  }

  let body: ReactNode
  if (failed) {
    const error = toApiError(query.error)
    body = (
      <PageError
        title={t('overview.chart.loadFailed')}
        message={apiErrorMessage(error, t)}
        traceId={error.traceId}
        details={{
          code: error.code,
          status: error.status || undefined,
          occurredAt: (
            serverClock?.fromDevice(new Date(query.errorUpdatedAt)) ??
            new Date(query.errorUpdatedAt)
          ).toISOString(),
          timeZone: f.timeZone,
        }}
        onRetry={() => void query.refetch()}
      />
    )
  } else if (!data || query.isError) {
    body = (
      <>
        <SkeletonFigures forecast={range === 'currentShift'} />
        <Calculating key={range} long={isLong(range)} />
      </>
    )
  } else if (!answer) {
    body = <Note text={t('overview.chart.noShift')} />
  } else if (!drawn) {
    body = <Note text={t('overview.chart.empty')} />
  } else {
    const model = chartModel(range, answer, drawn, f)
    const forecastDrawn = model.lines.some(line => line.kind === 'forecast')
    const runningDrawn = model.lines.some(line => (line.running?.length ?? 0) > 0)
    body = (
      <>
        {series.length > 1 && (
          <p className='pl-14 text-[13px] text-text-2'>
            {series
              .map(item =>
                t('overview.chart.unitTotals', {
                  unit: item.uom ?? t('overview.chart.noUnit'),
                  good: f.quantity(item.totals.good),
                  plan: f.quantity(item.totals.plan),
                }),
              )
              .join(' · ')}
          </p>
        )}
        <Totals range={range} answer={answer} series={drawn} f={f} />
        <CanvasBoundary
          key={canvas.attempt}
          fallback={
            <PageError
              title={t('overview.chart.loadFailed')}
              message={t('overview.chart.codeFailed')}
              onRetry={() =>
                setCanvas(current => ({ Chart: lazy(loadCanvas), attempt: current.attempt + 1 }))
              }
            />
          }
        >
          <Suspense fallback={<Skeleton className={cn('w-full rounded-md', CHART_HEIGHT)} />}>
            <canvas.Chart model={model} />
          </Suspense>
        </CanvasBoundary>
        <div className='flex flex-wrap gap-x-5 gap-y-1.5 pl-14 text-[12.5px] font-medium text-text-3'>
          <Swatch kind='good' text={t('overview.chart.good')} />
          <Swatch kind='plan' text={t('overview.chart.plan')} />
          {forecastDrawn && <Swatch kind='forecast' text={t('overview.chart.forecastLine')} />}
          {runningDrawn && (
            <Swatch
              kind='running'
              text={
                range === 'last7Days'
                  ? t('overview.chart.shiftRunning')
                  : t('overview.chart.dayRunning')
              }
            />
          )}
        </div>
      </>
    )
  }

  return (
    <section
      aria-label={t('overview.chart.title')}
      className='flex flex-col gap-4 rounded-lg border border-line bg-surface px-5.5 pt-5 pb-4.5'
    >
      <div className='flex flex-wrap items-center gap-x-3.5 gap-y-2.5'>
        <span
          aria-hidden='true'
          className='flex size-7.5 flex-none items-center justify-center rounded-full bg-[#DCE9FF] text-[#2563EB]'
        >
          <TrendingUpIcon className='size-4' />
        </span>
        <div className='flex min-w-0 flex-col gap-0.5'>
          <h2 className='text-[16.5px] leading-tight font-semibold'>{t('overview.chart.title')}</h2>
          <span className='text-[13px] text-text-2'>{subtitle(range, answer, f)}</span>
        </div>
        <span className='flex-1' />
        {isLong(range) && data?.asOf && (
          <span className='flex items-center gap-2 text-[12.5px] text-text-3'>
            {t('overview.chart.asOf', { time: f.time(data.asOf) })}
            <Button
              size='sm'
              disabled={query.isFetching}
              onClick={() => void query.refetch({ cancelRefetch: false })}
            >
              <RefreshCwIcon aria-hidden='true' />
              {t('overview.chart.refresh')}
            </Button>
          </span>
        )}
        {series.length > 1 && (
          <Segmented
            label={t('overview.chart.unitLabel')}
            options={series.map(item => ({
              value: unitKey(item),
              text: item.uom ?? t('overview.chart.noUnit'),
            }))}
            value={drawn ? unitKey(drawn) : undefined}
            onChange={chooseUnit}
          />
        )}
        <Segmented
          label={t('overview.chart.rangeLabel')}
          options={PRODUCTION_RANGES.map(value => ({
            value,
            text: t(`overview.chart.range.${value}`),
          }))}
          value={range}
          onChange={next => {
            if (next !== range) props.onRangeChange(next)
          }}
        />
      </div>
      {body}
      {leftOut > 0 && (
        <p className='pl-14 text-[13px] font-medium text-state-planned-fg'>
          {t('overview.leftOut', { count: leftOut })}
        </p>
      )}
    </section>
  )
}
