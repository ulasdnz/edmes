import { LineChart, type LineSeriesOption } from 'echarts/charts'
import {
  GridComponent,
  type GridComponentOption,
  MarkLineComponent,
  type MarkLineComponentOption,
  TooltipComponent,
  type TooltipComponentOption,
} from 'echarts/components'
import { type ComposeOption, type EChartsType, init, use } from 'echarts/core'
import { CanvasRenderer } from 'echarts/renderers'
import { type ReactNode, useEffect, useRef } from 'react'

use([LineChart, GridComponent, TooltipComponent, MarkLineComponent, CanvasRenderer])

type Option = ComposeOption<
  LineSeriesOption | GridComponentOption | TooltipComponentOption | MarkLineComponentOption
>

// good and forecast are drawn blue, plan and planAhead grey; forecast dashed
export type LineKind = 'good' | 'plan' | 'planAhead' | 'forecast'

export interface ChartLine {
  id: string
  name: string
  kind: LineKind
  // [x, y]: x is epoch milliseconds on a time axis, the category's index otherwise
  points: ReadonlyArray<readonly [number, number]>
  // The indexes of the points of a period still running, drawn hollow
  running?: readonly number[]
  // Written at the line's right end: "TARGET" over "19,200", above or below the end so that two
  // close ends do not cover each other
  endLabel?: { title: string; value: string; place: 'above' | 'below' }
}

export interface ChartModel {
  // What the chart says, for a screen reader
  label: string
  x:
    | { kind: 'time'; from: number; end: number; tickMs: number }
    | { kind: 'category'; labels: readonly string[] }
  lines: readonly ChartLine[]
  // The dashed vertical line at now, on a time axis
  now: { at: number; label: string } | null
  formatTime: (ms: number) => string
  formatValue: (value: number) => string
}

// The canvas's line colours; the others are theme.css tokens (text, text-3, line, line-2, surface)
const GOOD = '#2563EB'
const PLAN = '#94A3B8'
const TEXT = '#16202e'
const TEXT_3 = '#5f6a7a'
const LINE = '#dce1e8'
const LINE_2 = '#ebeef3'
const SURFACE = '#ffffff'
const FONT = "Barlow, Bahnschrift, 'Segoe UI', system-ui, sans-serif"

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`)

type TooltipItem = { marker?: unknown; seriesName?: string; value?: unknown; axisValue?: unknown }

// A time axis counts from the period's start, so its ticks fall on the start's own minutes
// (06:00, 07:00 in the plant), not on whole UTC hours
const originOf = (model: ChartModel) => (model.x.kind === 'time' ? model.x.from : 0)

function tooltipHtml(params: unknown, model: ChartModel): string {
  const items = (Array.isArray(params) ? params : [params]) as TooltipItem[]
  const [first] = items
  if (!first) return ''
  const title =
    model.x.kind === 'time'
      ? model.formatTime(originOf(model) + Number(first.axisValue))
      : String(first.axisValue ?? '')
  const rows = items.map(item => {
    const y = Array.isArray(item.value) ? Number(item.value[1]) : Number(item.value)
    const marker = typeof item.marker === 'string' ? item.marker : ''
    return `${marker}${escapeHtml(item.seriesName ?? '')} <b>${escapeHtml(model.formatValue(y))}</b>`
  })
  return [escapeHtml(title), ...rows].join('<br/>')
}

function seriesOf(line: ChartLine, model: ChartModel, first: boolean): LineSeriesOption {
  const blue = line.kind === 'good' || line.kind === 'forecast'
  const color = blue ? GOOD : PLAN
  const time = model.x.kind === 'time'
  const running = new Set(line.running ?? [])
  const origin = originOf(model)
  const { endLabel, kind } = line
  return {
    id: line.id,
    name: line.name,
    type: 'line',
    color,
    z: blue ? 3 : 2,
    data: line.points.map(([x, y], index) => {
      const value = time ? [x - origin, y] : y
      return running.has(index)
        ? { value, itemStyle: { color: SURFACE, borderColor: color, borderWidth: 2 } }
        : value
    }),
    showSymbol: !time,
    symbol: 'circle',
    symbolSize: 7,
    itemStyle: { color },
    lineStyle: {
      color,
      width: kind === 'good' ? 2.5 : 2,
      type: kind === 'forecast' ? [5, 5] : 'solid',
      opacity: kind === 'forecast' ? 0.8 : 1,
    },
    emphasis: { disabled: true },
    ...(kind === 'good' && time
      ? {
          areaStyle: {
            color: {
              type: 'linear',
              x: 0,
              y: 0,
              x2: 0,
              y2: 1,
              colorStops: [
                { offset: 0, color: 'rgba(37, 99, 235, 0.2)' },
                { offset: 1, color: 'rgba(37, 99, 235, 0)' },
              ],
            },
          },
        }
      : {}),
    ...(endLabel
      ? {
          endLabel: {
            show: true,
            distance: 10,
            verticalAlign: endLabel.place === 'above' ? 'bottom' : 'top',
            formatter: () => `{title|${endLabel.title}}\n{value|${endLabel.value}}`,
            rich: {
              title: { fontSize: 11, fontWeight: 600, color: TEXT_3, lineHeight: 14 },
              value: { fontSize: 14, fontWeight: 600, color: TEXT, lineHeight: 17 },
            },
          },
        }
      : {}),
    ...(first && model.now
      ? {
          markLine: {
            silent: true,
            symbol: 'none',
            lineStyle: { color: TEXT, type: [3, 4], width: 1, opacity: 0.45 },
            label: {
              position: 'end',
              formatter: () => model.now?.label ?? '',
              color: TEXT_3,
              fontSize: 11.5,
              fontWeight: 600,
            },
            data: [{ xAxis: model.now.at - origin }],
          },
        }
      : {}),
  }
}

function optionOf(model: ChartModel): Option {
  const axisLabel = { color: TEXT_3, fontSize: 11.5, fontWeight: 500 as const }
  const ends = model.lines.some(line => line.endLabel)
  const origin = originOf(model)
  return {
    animation: false,
    textStyle: { fontFamily: FONT },
    grid: { left: 8, right: ends ? 92 : 20, top: model.now ? 30 : 14, bottom: 6 },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'line', lineStyle: { color: LINE } },
      formatter: params => tooltipHtml(params, model),
    },
    xAxis:
      model.x.kind === 'time'
        ? {
            type: 'value',
            min: 0,
            max: model.x.end - origin,
            interval: model.x.tickMs,
            axisLabel: {
              ...axisLabel,
              hideOverlap: true,
              formatter: (value: number) => model.formatTime(origin + value),
            },
            axisLine: { lineStyle: { color: LINE } },
            axisTick: { show: true, lineStyle: { color: LINE } },
            splitLine: { show: false },
          }
        : {
            type: 'category',
            data: [...model.x.labels],
            axisLabel: { ...axisLabel, hideOverlap: true },
            axisLine: { lineStyle: { color: LINE } },
            axisTick: { alignWithLabel: true, lineStyle: { color: LINE } },
          },
    yAxis: {
      type: 'value',
      min: 0,
      axisLabel: { ...axisLabel, formatter: (value: number) => model.formatValue(value) },
      splitLine: { lineStyle: { color: LINE_2 } },
    },
    series: model.lines.map((line, index) => seriesOf(line, model, index === 0)),
  }
}

// ECharts only, loaded lazily with the chart: the Overview's other parts never wait for it
export default function ProductionChartCanvas(props: {
  model: ChartModel
  onFinished?: () => void
}): ReactNode {
  const box = useRef<HTMLDivElement>(null)
  const chart = useRef<EChartsType | null>(null)
  const { model, onFinished } = props

  useEffect(() => {
    const element = box.current
    if (!element) return
    const instance = init(element, undefined, { renderer: 'canvas' })
    chart.current = instance
    const resize = new ResizeObserver(() => instance.resize())
    resize.observe(element)
    return () => {
      resize.disconnect()
      instance.dispose()
      chart.current = null
    }
  }, [])

  // Before the option, so a chart drawn without animation still reports
  useEffect(() => {
    const instance = chart.current
    if (!instance || !onFinished) return
    instance.on('finished', onFinished)
    return () => {
      // On unmount the first effect has disposed of it already
      if (!instance.isDisposed()) instance.off('finished', onFinished)
    }
  }, [onFinished])

  useEffect(() => {
    chart.current?.setOption(optionOf(model), { notMerge: true })
  }, [model])

  return <div ref={box} role='img' aria-label={model.label} className='h-65 w-full' />
}
