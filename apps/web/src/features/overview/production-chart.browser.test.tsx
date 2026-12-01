import type { AppCore } from '@mes/frontend/core'
import { type ProductionRange, productionOptions } from '@mes/frontend/data/performance/monitoring'
import type { ProductionAnswer } from '@mes/frontend/data/performance/monitoring-types'
import { getInstanceByDom } from 'echarts/core'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiAnswer, ApiRequest } from '../../test/fake-api'
import { renderInApp } from '../../test/render'
import { OverviewPage } from './overview-page'
import { ProductionChart } from './production-chart'
import {
  has,
  metreSeries,
  monitoringRequests,
  rowEntry,
  serve,
  shiftProduction,
  shiftSeries,
  signedInCore,
  todayProduction,
  weekProduction,
} from './test-fixtures'

const USER = 'u1'

// The chart with its range kept as the route keeps it
function Chart(props: {
  initial: ProductionRange
  onRangeChange?: (range: ProductionRange) => void
}) {
  const [range, setRange] = useState(props.initial)
  return (
    <ProductionChart
      range={range}
      userId={USER}
      onRangeChange={next => {
        props.onRangeChange?.(next)
        setRange(next)
      }}
    />
  )
}

async function show(range: ProductionRange, core?: AppCore) {
  return renderInApp(<Chart initial={range} />, { core: core ?? (await signedInCore()) })
}

type Screen = Awaited<ReturnType<typeof show>>

const card = (screen: Screen) => screen.getByRole('region', { name: 'Production', exact: true })

// The first chart of the run also loads the chart's own chunk
const CHART_LOADS = { timeout: 10_000 }

const chartRequests = (asked: ApiRequest[]) =>
  asked.filter(request => request.path === '/monitoring/production')

// The series the drawn chart holds, by id, once ECharts has drawn it
async function drawnSeries(screen: Screen): Promise<string[]> {
  const chart = card(screen).getByRole('img')
  let ids: string[] = []
  await expect
    .poll(() => {
      const element = chart.query()
      const option = element ? getInstanceByDom(element as HTMLElement)?.getOption() : undefined
      ids = ((option?.series ?? []) as Array<{ id?: string }>).map(series => String(series.id))
      return ids.length
    }, CHART_LOADS)
    .toBeGreaterThan(0)
  return ids
}

describe('production chart', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
  })

  // scenario: ProductionChart / happy path / the canvas's shift answer
  it('shows the shift against plan with its end-of-shift forecast', async () => {
    serve()
    const screen = await show('currentShift')
    const production = card(screen)
    await has(production, 'Produced10,620−515 scrap')
    await has(production, 'Plan to now11,280')
    await has(production, 'Against plan−660 units94.1% of plan')
    await has(production, 'End-of-shift forecast18,0771,123 units below target')
    await has(production, 'Cumulative good output against plan · 06:00–14:00')
    expect(await drawnSeries(screen)).toEqual(['good', 'plan', 'planAhead', 'forecast'])
    await expect.element(production.getByRole('img')).toHaveAccessibleName(/10,620/)
    expect(production.getByRole('group', { name: 'Unit' }).elements()).toHaveLength(0)
    expect(production.getByRole('button', { name: 'Refresh' }).elements()).toHaveLength(0)
    await expect
      .element(production.getByRole('button', { name: 'Current shift' }))
      .toHaveAttribute('aria-pressed', 'true')
  })

  // scenario: ProductionChart / edge cases / forecastAtEnd null → no forecast block or segment
  it('draws no forecast without forecastAtEnd', async () => {
    serve({
      productionAnswer: () => ({
        body: shiftProduction([shiftSeries({ forecastAtEnd: null })]),
      }),
    })
    const screen = await show('currentShift')
    const production = card(screen)
    await has(production, 'Against plan−660 units')
    expect(await drawnSeries(screen)).toEqual(['good', 'plan', 'planAhead'])
    expect(production.element().textContent).not.toContain('End-of-shift forecast')
    expect(production.element().textContent).not.toContain('Forecast')
  })

  // scenario: ProductionChart / happy path / Today clicked → onRangeChange('today'), range=today only
  it('asks only for the chart of the range picked', async () => {
    const asked = serve()
    const picked: ProductionRange[] = []
    function Page() {
      const [range, setRange] = useState<ProductionRange>('currentShift')
      return (
        <OverviewPage
          range={range}
          onRangeChange={next => {
            picked.push(next)
            setRange(next)
          }}
        />
      )
    }
    const screen = await renderInApp(<Page />, {
      core: await signedInCore(),
      router: true,
      path: '/',
    })
    await has(card(screen), '10,620')
    await has(screen.getByRole('listitem', { name: /^Press INJ-03,/ }), 'JO-INJ-03')
    const before = monitoringRequests(asked).length

    await card(screen).getByRole('button', { name: 'Today' }).click()
    expect(picked).toEqual(['today'])
    await has(card(screen), 'Produced20,900')
    await has(
      card(screen),
      'Cumulative good output against plan · Tuesday, December 1, 00:00–24:00',
    )
    await expect
      .element(card(screen).getByRole('button', { name: 'Today' }))
      .toHaveAttribute('aria-pressed', 'true')
    const after = monitoringRequests(asked).slice(before)
    expect(after.map(request => `${request.path}?${request.query}`)).toEqual([
      '/monitoring/production?range=today',
    ])
    expect(card(screen).element().textContent).not.toContain('End-of-shift forecast')
  })

  // scenario: ProductionChart / happy path / one series → no unit picker
  // scenario: ProductionChart / happy path / two → picker defaulting to the larger planMinutes,
  // remembered on the device
  it('picks the unit with the most planned time and remembers a choice', async () => {
    serve({
      productionAnswer: () => ({ body: shiftProduction([shiftSeries(), metreSeries()]) }),
    })
    const first = await show('currentShift')
    const units = card(first).getByRole('group', { name: 'Unit' })
    await expect
      .element(units.getByRole('button', { name: 'm' }))
      .toHaveAttribute('aria-pressed', 'true')
    await has(card(first), 'pcs 10,620 / 11,280 · m 3,120 / 3,300')
    await has(card(first), 'Produced3,120')
    await has(card(first), '5,295')

    await units.getByRole('button', { name: 'pcs' }).click()
    await expect
      .element(units.getByRole('button', { name: 'pcs' }))
      .toHaveAttribute('aria-pressed', 'true')
    await has(card(first), 'Produced10,620')
    expect(JSON.parse(localStorage.getItem(`edmes.web.prefs.${USER}`) ?? '{}')).toMatchObject({
      chartUnit: 'pcs',
    })
    await first.unmount()

    const again = await show('currentShift')
    await expect
      .element(
        card(again).getByRole('group', { name: 'Unit' }).getByRole('button', { name: 'pcs' }),
      )
      .toHaveAttribute('aria-pressed', 'true')
    await has(card(again), 'Produced10,620')
  })

  it('falls back to the default unit when the remembered one is not in the answer', async () => {
    localStorage.setItem(
      `edmes.web.prefs.${USER}`,
      JSON.stringify({ sidebar: 'full', chartUnit: 'kg' }),
    )
    serve({
      productionAnswer: () => ({ body: shiftProduction([shiftSeries(), metreSeries()]) }),
    })
    const screen = await show('currentShift')
    await expect
      .element(card(screen).getByRole('group', { name: 'Unit' }).getByRole('button', { name: 'm' }))
      .toHaveAttribute('aria-pressed', 'true')
  })

  // scenario: ProductionChart / happy path / 7 and 30 days → "as of HH:MM" and Refresh, without
  // cancelling
  it('reads seven days once, then again only through Refresh', async () => {
    let release: (answer: ApiAnswer) => void = () => {}
    let calls = 0
    const asked = serve({
      productionAnswer: () => {
        calls += 1
        if (calls === 1) return { body: weekProduction() }
        return new Promise<ApiAnswer>(resolve => (release = resolve))
      },
    })
    const screen = await show('last7Days')
    const production = card(screen)
    await has(production, 'as of 10:42')
    await has(production, 'Good output and plan of each shift · November 25 – December 1')
    await has(production, 'good units in 4 shifts')
    expect(await drawnSeries(screen)).toEqual(['good', 'plan'])
    const refresh = production.getByRole('button', { name: 'Refresh' })
    await expect.element(refresh).toBeEnabled()

    await refresh.click()
    await expect.element(refresh).toBeDisabled()
    expect(chartRequests(asked)).toHaveLength(2)
    // the chart stays while it is read again
    await has(production, 'as of 10:42')
    release({ body: weekProduction('2026-12-01T07:50:00.000Z') })
    await has(production, 'as of 10:50')
    await expect.element(refresh).toBeEnabled()
    expect(chartRequests(asked)).toHaveLength(2)
  })

  // scenario: ProductionChart / edge cases / 30 days loading → the long-range note and an advancing
  // counter
  it('counts the seconds of a long read and says long ranges take longer', async () => {
    serve({ productionAnswer: () => new Promise<never>(() => {}) })
    const screen = await show('last30Days')
    const loading = card(screen).getByRole('status', { name: 'Calculating the production chart' })
    await has(loading, 'Long ranges take longer to compute.')
    await has(loading, 'Calculating… 0:00')
    await expect
      .poll(() => loading.element().textContent, { timeout: 4000 })
      .toMatch(/Calculating… 0:0[1-9]/)
    expect(card(screen).element().textContent).not.toMatch(/\d{1,3},\d{3}/)
  })

  it('cancels a long read when another range is picked, and says nothing of long ranges for today', async () => {
    serve({ productionAnswer: () => new Promise<never>(() => {}) })
    const core = await signedInCore()
    const screen = await show('last30Days', core)
    await expect
      .element(card(screen).getByText('Long ranges take longer to compute.'))
      .toBeVisible()
    const month = productionOptions(core.api, 'last30Days').queryKey
    expect(core.queryClient.isFetching({ queryKey: month })).toBe(1)

    await card(screen).getByRole('button', { name: 'Today' }).click()
    await expect.poll(() => core.queryClient.isFetching({ queryKey: month })).toBe(0)
    await has(
      card(screen).getByRole('status', { name: 'Calculating the production chart' }),
      'Calculating… 0:00',
    )
    expect(card(screen).element().textContent).not.toContain('Long ranges take longer to compute.')
  })

  // scenario: ProductionChart / edge cases / 503 monitoring.section_unavailable → its message and
  // Try again; exactly one request
  it('shows a failed read with Try again and does not ask again by itself', async () => {
    let down = true
    const asked = serve({
      productionAnswer: () =>
        down
          ? {
              status: 503,
              body: {
                error: {
                  code: 'monitoring.section_unavailable',
                  message: 'The production figures are not available right now.',
                },
              },
            }
          : undefined,
    })
    const screen = await show('currentShift')
    const alert = card(screen).getByRole('alert')
    await has(alert, 'The production chart could not be loaded')
    await has(alert, 'The production figures are not available right now.')
    expect(chartRequests(asked)).toHaveLength(1)

    down = false
    await alert.getByRole('button', { name: 'Try again' }).click()
    await has(card(screen), 'Produced10,620')
    expect(chartRequests(asked)).toHaveLength(2)
  })

  // scenario: ProductionChart / edge cases / range: null → "No shift is running now"
  it('says no shift is running when the current shift has no range', async () => {
    const noShift: ProductionAnswer = {
      data: { range: null, step: null, series: [], asOf: null, errors: [] },
    }
    serve({ productionAnswer: () => ({ body: noShift }) })
    const screen = await show('currentShift')
    await has(card(screen), 'No shift is running now')
    expect(card(screen).getByRole('img').elements()).toHaveLength(0)
    expect(card(screen).element().textContent).not.toContain('1970')
  })

  // scenario: ProductionChart / edge cases / no series → "Nothing produced or planned in this range"
  it('says nothing was produced or planned when the range has no series', async () => {
    serve({ productionAnswer: () => ({ body: todayProduction([]) }) })
    const screen = await show('today')
    await has(card(screen), 'Nothing produced or planned in this range')
    expect(card(screen).getByRole('img').elements()).toHaveLength(0)
  })

  it('names how many work centers the chart leaves out', async () => {
    const answer = shiftProduction()
    answer.data.errors = [
      {
        part: 'production',
        code: 'error.tag_kind_mismatch',
        workCenterIds: [rowEntry('INJ-01').workCenterId, rowEntry('INJ-02').workCenterId],
        message: 'The tag cannot measure the mode',
      },
    ]
    serve({ productionAnswer: () => ({ body: answer }) })
    const screen = await show('currentShift')
    await has(card(screen), '2 work centers left out')
  })
})
