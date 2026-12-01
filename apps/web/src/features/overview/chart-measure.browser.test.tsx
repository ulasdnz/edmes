import { describe, expect, it } from 'vitest'
import { render } from 'vitest-browser-react'
import ProductionChartCanvas, { type ChartLine, type ChartModel } from './production-chart-canvas'

const FROM = Date.parse('2026-12-01T03:00:00.000Z')
const STEP_MS = 16 * 60_000
const POINTS = 30

const line = (id: string, kind: ChartLine['kind'], perStep: number): ChartLine => ({
  id,
  name: id,
  kind,
  points: Array.from({ length: POINTS }, (_, index) => [
    FROM + (index + 1) * STEP_MS,
    Math.round(perStep * (index + 1)),
  ]),
})

// The most a range draws: good, plan, plan to the end and forecast, and two units' worth of headroom
const SIX_LINES: ChartModel = {
  label: 'Six lines of 30 points',
  x: { kind: 'time', from: FROM, end: FROM + POINTS * STEP_MS, tickMs: 60 * 60_000 },
  lines: [
    line('good', 'good', 640),
    line('plan', 'plan', 680),
    {
      ...line('planAhead', 'planAhead', 700),
      endLabel: { title: 'TARGET', value: '21,000', place: 'above' },
    },
    {
      ...line('forecast', 'forecast', 660),
      endLabel: { title: 'FORECAST', value: '19,800', place: 'below' },
    },
    line('good-m', 'good', 210),
    line('plan-m', 'plan', 220),
  ],
  now: { at: FROM + 20 * STEP_MS, label: 'Now 11:20' },
  formatTime: ms => new Date(ms).toISOString().slice(11, 16),
  formatValue: value => new Intl.NumberFormat('en').format(value),
}

describe('chart measurement', () => {
  // scenario: ChartMeasure / happy path / six series of 30 points → canvas present, finished fired
  it('draws six lines of 30 points and reports the time from mount to finished', async () => {
    const times: number[] = []
    for (let run = 0; run < 5; run++) {
      let finishedAt = 0
      const startedAt = performance.now()
      const screen = await render(
        <ProductionChartCanvas
          model={SIX_LINES}
          onFinished={() => {
            if (finishedAt === 0) finishedAt = performance.now()
          }}
        />,
      )
      await expect.poll(() => finishedAt).toBeGreaterThan(0)
      expect(screen.container.querySelector('canvas')).not.toBeNull()
      times.push(Math.round((finishedAt - startedAt) * 10) / 10)
      await screen.unmount()
    }
    expect(times).toHaveLength(5)
    // Reported, not held to a limit: the plan's "Measurements" records them
    console.info(
      `production chart, six lines of 30 points, mount to finished (ms): ${times.join(', ')}`,
    )
  })
})
