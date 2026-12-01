import { workCentersOptions } from '@mes/frontend/data/performance/monitoring'
import type { WorkCenterEntry } from '@mes/frontend/data/performance/monitoring-types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Locator } from 'vitest/browser'
import { unavailable } from '../../test/fake-api'
import { renderInApp } from '../../test/render'
import { OverviewPage } from './overview-page'
import {
  ASOF,
  has,
  injection2,
  listEntry,
  rowEntry,
  serve,
  signedInCore,
  tenWorkCenters,
  URGENT_CODES,
  unplanned,
  VIEWER,
} from './test-fixtures'
import { WorkCenterRows } from './work-center-rows'

async function show(entries: WorkCenterEntry[], language: 'en' | 'tr' = 'en') {
  const core = await signedInCore()
  return renderInApp(<WorkCenterRows entries={entries} />, {
    core,
    router: true,
    path: '/',
    language,
  })
}

type Screen = Awaited<ReturnType<typeof show>>

const row = (screen: Screen, code: string) =>
  screen.getByRole('listitem', { name: new RegExp(`^Press ${code},`) })

// The rows' accessible names, in the order drawn
const rowNames = (screen: Screen) =>
  screen
    .getByRole('listitem')
    .elements()
    .map(item => document.getElementById(item.getAttribute('aria-labelledby') ?? '')?.textContent)

const codesInOrder = (screen: Screen) =>
  rowNames(screen).map(name => name?.match(/[A-Z]{3}-\d\d/)?.[0])

function percentOf(element: Element | null | undefined, property: 'left' | 'width'): number {
  if (!(element instanceof HTMLElement)) throw new Error(`no element to read ${property} from`)
  return Number.parseFloat(element.style[property])
}

const marker = (item: Locator) => item.element().querySelector('[data-slot="now-marker"]')

describe('overview rows', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  // scenario: OverviewRows / happy path / 10 work centers → 8 rows in urgency order and the link
  it('draws the eight most urgent in urgency order, whatever the order of the answer', async () => {
    serve()
    const screen = await show(tenWorkCenters())
    await has(row(screen, 'INJ-03'), 'JO-INJ-03')
    expect(codesInOrder(screen)).toEqual(URGENT_CODES)
    await expect
      .element(screen.getByText('Showing 8 of 10 work centers, stops first', { exact: true }))
      .toBeVisible()
    const link = screen.getByRole('link', { name: 'View all 10 work centers on Live floor' })
    await expect.element(link).toHaveAttribute('href', '/live-floor')
  })

  it('names each row by its state and how long it has lasted', async () => {
    serve()
    const screen = await show(tenWorkCenters())
    await expect
      .element(
        screen.getByRole('listitem', { name: /^Press INJ-02, Unplanned stop for 14 min \d\d s$/ }),
      )
      .toBeVisible()
    await expect
      .element(screen.getByRole('listitem', { name: /^Press INJ-01, Running for 1 h 12 min$/ }))
      .toBeVisible()
  })

  // scenario: OverviewRows / happy path / the row's columns
  it('draws a row with its shape, job, figures, OEE change, factors and operator', async () => {
    serve({ details: code => (code === 'INJ-02' ? injection2() : rowEntry(code)) })
    const screen = await show(tenWorkCenters())
    const item = row(screen, 'INJ-02')
    await has(item, 'JO-1043')
    expect(item.element().querySelector('[data-shape="octagon"]')).not.toBeNull()
    await has(item, 'Press INJ-02')
    await expect.poll(() => item.element().textContent).toMatch(/INJ-02\s*·\s*14 min \d\d s/)
    await has(item, 'Cap 38 mm blue')
    await has(item, '6,150 / 20,000 pcs')
    await expect.element(item.getByText('Behind', { exact: true })).toBeVisible()
    await has(item, '61.5%')
    await expect.element(item.getByText('−0.8 pts', { exact: true })).toBeVisible()
    await expect.element(item.getByTitle('0.8 points lower than the previous shift')).toBeVisible()
    await has(item, 'A 90% P 70% Q 97%')
    await has(item, 'Burak Çelik')
    await has(item, 'BÇ')
    expect(item.element().textContent).not.toContain('No operator')
  })

  it('shows a rise against the previous shift with its sign', async () => {
    serve()
    const screen = await show(tenWorkCenters())
    const item = row(screen, 'INJ-01')
    await expect.element(item.getByText('+1.4 pts', { exact: true })).toBeVisible()
    await expect.element(item.getByTitle('1.4 points higher than the previous shift')).toBeVisible()
  })

  // scenario: OverviewRows / happy path / timeline segments by time, stripes and the now marker
  it('places the timeline segments by time, stripes a stop without a reason and marks now', async () => {
    serve({ details: code => (code === 'INJ-02' ? injection2() : rowEntry(code)) })
    const screen = await show(tenWorkCenters())
    const item = row(screen, 'INJ-02')
    const first = item.getByTitle('Running 06:00–08:00', { exact: true })
    await expect.element(first).toBeInTheDocument()
    expect(percentOf(first.element(), 'width')).toBe(25)
    expect(percentOf(first.element(), 'left')).toBe(0)
    const striped = item.getByTitle('Unplanned stop without a reason 08:00–08:10', {
      exact: true,
    })
    expect(getComputedStyle(striped.element()).backgroundImage).toContain(
      'repeating-linear-gradient',
    )
    const running = getComputedStyle(first.element()).backgroundImage
    expect(running).not.toContain('repeating-linear-gradient')
    // 10:55 of an 06:00–14:00 shift: 295 of 480 minutes
    expect(percentOf(marker(item), 'left')).toBeCloseTo(61.46, 0)
    await expect
      .element(
        screen.getByRole('img', {
          name: /^Press INJ-02 this shift, 06:00 to now: 4 h 31 min running, 23 min 30 s stopped$/,
        }),
      )
      .toBeVisible()
    await expect
      .element(screen.getByText(/^Bar = shift 06:00–14:00, marker = now 10:5\d$/))
      .toBeVisible()
    const legend = screen.container.querySelector('[data-slot="timeline-legend"]')
    expect([...(legend?.children ?? [])].slice(1).map(swatch => swatch.textContent)).toEqual([
      'Running',
      'Unplanned stop',
      'Unplanned stop without a reason',
      'Planned stop',
      'Idle',
    ])
  })

  // scenario: OverviewRows / happy path / unplanned stop row → alert tint
  it('tints an unplanned stop row and leaves the others plain', async () => {
    serve()
    const screen = await show(tenWorkCenters())
    await expect.element(row(screen, 'INJ-02')).toBeVisible()
    const tint = 'rgb(253, 232, 228)'
    expect(getComputedStyle(row(screen, 'INJ-02').element()).borderTopColor).toBe(tint)
    expect(getComputedStyle(row(screen, 'PCK-01').element()).borderTopColor).toBe(tint)
    expect(getComputedStyle(row(screen, 'ASM-01').element()).borderTopColor).not.toBe(tint)
    expect(getComputedStyle(row(screen, 'INJ-01').element()).borderTopColor).not.toBe(tint)
  })

  // scenario: OverviewRows / boundaries / 8 or fewer work centers → no "View all" link
  it('has no Live floor link and no count line for eight work centers or fewer', async () => {
    const eight = tenWorkCenters().filter(entry => URGENT_CODES.includes(entry.code ?? ''))
    serve({ list: eight })
    const screen = await show(eight)
    await has(row(screen, 'INJ-03'), 'JO-INJ-03')
    expect(screen.getByRole('listitem').elements()).toHaveLength(8)
    expect(screen.getByRole('link').elements()).toHaveLength(0)
    expect(screen.container.textContent).not.toContain('Showing')
  })

  // scenario: OverviewRows / edge cases / signal null → no dot; not_receiving → hollow dot
  it('draws a filled dot for machine data, a hollow one without it and none when unknown', async () => {
    serve({
      details: code =>
        rowEntry(code, {
          signal: code === 'INJ-02' ? 'not_receiving' : code === 'PCK-01' ? null : 'receiving',
        }),
    })
    const screen = await show(tenWorkCenters())
    await has(row(screen, 'PCK-01'), 'JO-PCK-01')
    const filled = row(screen, 'INJ-01').getByRole('img', { name: 'Receiving machine data' })
    await expect.element(filled).toBeVisible()
    expect(getComputedStyle(filled.element()).backgroundColor).not.toBe('rgba(0, 0, 0, 0)')
    const hollow = row(screen, 'INJ-02').getByRole('img', { name: 'Not receiving machine data' })
    await expect.element(hollow).toBeVisible()
    expect(getComputedStyle(hollow.element()).backgroundColor).toBe('rgba(0, 0, 0, 0)')
    expect(getComputedStyle(hollow.element()).borderTopStyle).toBe('solid')
    const none = row(screen, 'PCK-01')
    expect(none.getByRole('img', { name: /machine data/ }).elements()).toHaveLength(0)
  })

  // scenario: OverviewRows / edge cases / no shift → bar from the first segment to now
  it('runs the bar from the first segment to now without a shift', async () => {
    serve({
      permissions: VIEWER.filter(code => code !== 'readSchedules'),
      details: code => ({
        ...rowEntry(code),
        shift: undefined,
        timeline: [
          {
            kind: 'running',
            from: '2026-12-01T05:55:00.000Z',
            to: '2026-12-01T06:55:00.000Z',
            reasonId: null,
            jobOrderId: null,
          },
          {
            kind: 'idle',
            from: '2026-12-01T06:55:00.000Z',
            to: ASOF,
            reasonId: null,
            jobOrderId: null,
          },
        ],
      }),
    })
    const screen = await show(tenWorkCenters())
    const item = row(screen, 'INJ-01')
    const first = item.getByTitle('Running 08:55–09:55', { exact: true })
    await expect.element(first).toBeInTheDocument()
    // one hour of the two from 08:55 to 10:55, a few seconds more as the test runs
    expect(percentOf(first.element(), 'width')).toBeCloseTo(50, 0)
    expect(percentOf(first.element(), 'left')).toBe(0)
    expect(percentOf(marker(item), 'left')).toBe(100)
    await expect
      .element(screen.getByText(/^Bar = first record to now, marker = now 10:5\d$/))
      .toBeVisible()
  })

  // scenario: OverviewRows / happy path / while the rows load, Q1's state with skeletons
  it('shows each row with its state and skeleton columns while the details load', async () => {
    serve({ rowsAnswer: () => new Promise<never>(() => {}) })
    const screen = await show(tenWorkCenters())
    const item = row(screen, 'INJ-02')
    await expect.element(item).toBeVisible()
    expect(item.element().querySelector('[data-shape="octagon"]')).not.toBeNull()
    expect(item.element().querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThan(0)
    expect(item.element().textContent).not.toMatch(/\d%/)
    expect(item.element().textContent).not.toContain('No job running')
    expect(item.element().textContent).not.toContain('No operator')
  })

  it('shows a skeleton, not a number, while the job figures predate the job', async () => {
    serve({
      details: code => {
        const base = rowEntry(code)
        return code === 'INJ-01'
          ? {
              ...base,
              job: {
                ...(base.job as NonNullable<WorkCenterEntry['job']>),
                startTime: '2026-12-01T07:54:50.000Z',
              },
            }
          : base
      },
    })
    const screen = await show(tenWorkCenters())
    const item = row(screen, 'INJ-01')
    await has(item, 'JO-INJ-01')
    expect(item.element().querySelector('[data-slot="skeleton"]')).not.toBeNull()
    expect(item.element().textContent).not.toContain('18,400')
  })

  it('says when no job runs, no operator is in and the job has not started', async () => {
    serve({
      details: code => {
        if (code === 'INJ-01') return rowEntry(code, { job: null, production: null, operators: [] })
        if (code === 'INJ-03') {
          const base = rowEntry(code)
          return {
            ...base,
            production: {
              ...(base.production as NonNullable<WorkCenterEntry['production']>),
              pace: 'not_started',
            },
            operators: [
              { operatorId: 'o1', name: 'Deniz Öztürk', checkedInAt: ASOF },
              { operatorId: 'o2', name: 'Ali Yılmaz', checkedInAt: ASOF },
              { operatorId: 'o3', name: 'Ceren Taş', checkedInAt: ASOF },
            ],
          }
        }
        return rowEntry(code)
      },
    })
    const screen = await show(tenWorkCenters())
    const idle = row(screen, 'INJ-01')
    await has(idle, 'No job running')
    await has(idle, 'No operator')
    const crew = row(screen, 'INJ-03')
    await has(crew, 'Deniz Öztürk')
    await has(crew, '+2 more')
    await expect.element(crew.getByText('Not started', { exact: true })).toBeVisible()
    await expect.element(row(screen, 'ASM-02').getByText('On pace', { exact: true })).toBeVisible()
  })

  // Review focus: no current shift → state, job and operators stay; OEE says No context
  it('keeps state, job and operators and says No context for a work center without a shift', async () => {
    const noContext = (section: WorkCenterEntry['errors'][number]['section']) => ({
      section,
      code: 'monitoring.no_context' as const,
      message: 'no current shift',
    })
    serve({
      details: code =>
        code === 'INJ-01'
          ? rowEntry(code, {
              shift: null,
              production: null,
              oee: null,
              oeePrevious: null,
              timeline: null,
              errors: ['shift', 'production', 'oee', 'oeePrevious', 'timeline'].map(section =>
                noContext(section as WorkCenterEntry['errors'][number]['section']),
              ),
            })
          : rowEntry(code),
    })
    const screen = await show(tenWorkCenters())
    const item = row(screen, 'INJ-01')
    await has(item, 'JO-INJ-01')
    await has(item, 'Hakan Aydın')
    await has(item, 'No context')
    const text = item.element().textContent ?? ''
    expect(text).not.toMatch(/\d%/)
    expect(text).not.toContain('Could not load')
    expect(item.getByRole('img', { name: /this shift/ }).elements()).toHaveLength(0)
  })

  it('names the rows and their columns in Turkish', async () => {
    serve()
    const screen = await show(tenWorkCenters(), 'tr')
    await expect
      .element(
        screen.getByRole('listitem', { name: /^Press INJ-02, Plansız duruş, 14 dk \d\d sn$/ }),
      )
      .toBeVisible()
    await expect
      .element(screen.getByRole('link', { name: '10 iş merkezinin tümünü Canlı sahada gör' }))
      .toBeVisible()
    await has(row(screen, 'INJ-01'), '+1,4 puan')
  })
})

describe('overview rows on the page', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  // scenario: OverviewRows / edge cases / rows request failed → Q1 state, could not load, cards stay
  it('keeps the rows with their state and the cards when the details fail, and retries', async () => {
    let failing = true
    serve({ rowsAnswer: () => (failing ? unavailable : undefined) })
    const core = await signedInCore()
    const screen = await renderInApp(
      <OverviewPage range='currentShift' onRangeChange={() => {}} />,
      { core, router: true, path: '/' },
    )
    await expect
      .element(screen.getByText('The work center details could not be loaded', { exact: true }))
      .toBeVisible()
    expect(codesInOrder(screen)).toEqual(URGENT_CODES)
    const item = row(screen, 'INJ-02')
    await expect.element(item).toHaveAccessibleName(/Unplanned stop for/)
    expect(item.element().querySelector('[data-shape="octagon"]')).not.toBeNull()
    await has(item, 'Could not load')
    expect(item.element().querySelector('[data-slot="skeleton"]')).toBeNull()
    await expect.element(screen.getByRole('region', { name: 'OEE', exact: true })).toBeVisible()
    await expect
      .element(screen.getByRole('region', { name: 'Work centers', exact: true }))
      .toBeVisible()

    failing = false
    await screen.getByRole('button', { name: 'Try again' }).click()
    await has(row(screen, 'INJ-02'), 'JO-INJ-02')
    expect(screen.container.textContent).not.toContain('could not be loaded')
  })

  // Ledger ruling (Task 4): the details' key is the set of ids, so a new order of the same set
  // reuses an answer in the old order; the rows follow the list's urgency, not the answer
  it('reorders the rows when the urgency changes within the same eight, without asking again', async () => {
    const asked = serve()
    const core = await signedInCore()
    const screen = await renderInApp(
      <OverviewPage range='currentShift' onRangeChange={() => {}} />,
      { core, router: true, path: '/' },
    )
    await has(row(screen, 'INJ-03'), 'JO-INJ-03')
    expect(codesInOrder(screen)).toEqual(URGENT_CODES)

    // INJ-03 stops without a reason, as the realtime patcher would write it into request 1
    const listKey = workCentersOptions(
      core.api,
      { include: ['state', 'stops'] },
      { timer: false },
    ).queryKey
    core.queryClient.setQueryData<{ data: WorkCenterEntry[] }>(listKey, old =>
      old
        ? {
            ...old,
            data: old.data.map(entry =>
              entry.code === 'INJ-03'
                ? listEntry('INJ-03', 'unplanned_stop', '07:50', unplanned('07:50', null))
                : entry,
            ),
          }
        : old,
    )
    await expect
      .poll(() => codesInOrder(screen))
      .toEqual(['INJ-02', 'INJ-03', 'PCK-01', 'ASM-01', 'INJ-04', 'ASM-02', 'EXT-01', 'INJ-01'])
    await has(row(screen, 'INJ-03'), 'JO-INJ-03')
    expect(asked.filter(request => request.query.has('workCenterIds'))).toHaveLength(1)
  })
})
