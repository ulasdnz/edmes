import type { PlantAnswer } from '@mes/frontend/data/performance/monitoring-types'
import { useQuery } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { serveApi } from '../../test/fake-api'
import { createTestCore, renderInApp } from '../../test/render'
import { fakeToken, signIn } from '../../test/session'
import { OverviewHeader } from './overview-header'
import { PlantCards } from './plant-cards'

const NOW = '2026-12-01T07:55:00.000Z'
const ASOF = '2026-12-01T07:41:00.000Z'

const ME = {
  _id: '0123456789abcdef01234567',
  roles: [],
  workCenterIds: [],
  specialities: [],
  props: {},
}

type Data = PlantAnswer['data']
type Oee = NonNullable<Data['oee']>
type States = NonNullable<Data['states']>

const SHIFT = {
  shiftId: 's1',
  name: 'Morning',
  startedAt: '2026-12-01T03:00:00.000Z',
  endsAt: '2026-12-01T11:00:00.000Z',
  workCenterCount: 10,
}

function plant(overrides: Partial<Data> = {}): PlantAnswer {
  return {
    data: {
      oee: {
        current: {
          status: 'ok',
          oee: 0.714,
          availability: 0.842,
          productivity: 0.881,
          quality: 0.963,
          asOf: ASOF,
        },
        previous: {
          status: 'ok',
          oee: 0.73,
          availability: 0.863,
          productivity: 0.872,
          quality: 0.97,
        },
        workCenterCount: 10,
      },
      states: {
        running: 6,
        unplanned_stop: 1,
        planned_stop: 2,
        idle: 1,
        total: 10,
        overrunPlannedStops: 1,
      },
      shifts: [SHIFT],
      errors: [],
      ...overrides,
    },
    meta: { serverTime: NOW },
  }
}

function withOee(change: Partial<Oee>): PlantAnswer {
  const base = plant()
  return plant({ oee: { ...(base.data.oee as Oee), ...change } })
}

function withStates(change: Partial<States>): PlantAnswer {
  const base = plant()
  return plant({ states: { ...(base.data.states as States), ...change } })
}

function leftOut(workCenterIds: string[]): PlantAnswer {
  return plant({
    errors: [
      { part: 'oee', code: 'error.tag_kind_mismatch', workCenterIds, message: 'tag kind mismatch' },
    ],
  })
}

function Cards(props: { load: () => Promise<PlantAnswer>; openStopsAnchor?: boolean }) {
  const query = useQuery({ queryKey: ['plant'], queryFn: props.load, retry: false })
  return <PlantCards query={query} openStopsAnchor={props.openStopsAnchor ?? true} />
}

async function signedIn() {
  serveApi(() => ({
    body: {
      data: ME,
      meta: { plantTimezone: 'Europe/Istanbul', serverTime: NOW, permissions: ['accessWebApp'] },
    },
  }))
  const core = createTestCore()
  await signIn(core, fakeToken(new Date()))
  return core
}

async function show(load: () => Promise<PlantAnswer>, openStopsAnchor = true) {
  const core = await signedIn()
  return renderInApp(<Cards load={load} openStopsAnchor={openStopsAnchor} />, { core })
}

async function showHeader(plantAnswer: PlantAnswer | undefined, canReadPlant = true) {
  const core = await signedIn()
  return renderInApp(<OverviewHeader plant={plantAnswer} canReadPlant={canReadPlant} />, { core })
}

const squash = (text: string | null) => (text ?? '').replace(/\s+/g, '')

async function has(region: { element(): Element }, expected: string) {
  await expect.poll(() => squash(region.element().textContent)).toContain(squash(expected))
}

describe('plant cards', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  // scenario: PlantCards / happy path / oee 0.714 against 0.730
  it('draws the OEE card with the previous shift, the change and the biggest loss', async () => {
    const screen = await show(async () => plant())
    const card = screen.getByRole('region', { name: 'OEE', exact: true })
    await has(card, '71.4%')
    await has(card, 'Plant OEE · all work centers')
    await has(card, 'Previous shift 73.0%')
    await has(card, 'Biggest loss Availability')
    await has(card, 'Updated 10:41')
    const change = card.getByTitle('1.6 points lower than the previous shift')
    await has(change, '▼1.6')
    expect(card.element().textContent).not.toContain('Show breakdown')
    expect(card.element().textContent).not.toContain('target')
  })

  it('points the change up when the plant is above the previous shift', async () => {
    const screen = await show(async () =>
      withOee({
        previous: { status: 'ok', oee: 0.7, availability: 0.8, productivity: 0.8, quality: 0.9 },
      }),
    )
    const card = screen.getByRole('region', { name: 'OEE', exact: true })
    await has(card.getByTitle('1.4 points higher than the previous shift'), '▲1.4')
  })

  // scenario: PlantCards / happy path / availability 0.842 vs 0.863
  it('draws a ring per factor with its change against the previous shift', async () => {
    const screen = await show(async () => plant())
    const availability = screen.getByRole('region', {
      name: 'Availability 84.2%, 2.1 points lower than the previous shift',
    })
    await has(availability, '84.2%')
    await has(availability, '▼2.1 vs previous shift')
    const productivity = screen.getByRole('region', {
      name: 'Productivity 88.1%, 0.9 points higher than the previous shift',
    })
    await has(productivity, '88.1%')
    await has(productivity, '▲0.9 vs previous shift')
    const quality = screen.getByRole('region', {
      name: 'Quality 96.3%, 0.7 points lower than the previous shift',
    })
    await has(quality, '96.3%')
    await has(quality, '▼0.7 vs previous shift')
  })

  // scenario: PlantCards / edge cases / oee.previous null → no change pills
  it('shows no change pills and no previous shift without a previous shift', async () => {
    const screen = await show(async () => withOee({ previous: null }))
    const card = screen.getByRole('region', { name: 'OEE', exact: true })
    await has(card, '71.4%')
    await has(card, 'Biggest loss Availability')
    expect(card.element().textContent).not.toContain('Previous shift')
    const availability = screen.getByRole('region', { name: 'Availability 84.2%' })
    await has(availability, '84.2%')
    expect(availability.element().textContent).not.toContain('vs previous shift')
  })

  // scenario: PlantCards / happy path / states 6/1/2/1 of 10, one overrunning
  it('draws the work centers card with the four counts and the overrunning stop', async () => {
    const screen = await show(async () => plant())
    const card = screen.getByRole('region', { name: 'Work centers' })
    await has(card, '6 of 10 running')
    await has(card, 'Running 6')
    await has(card, 'Planned stop 2')
    await has(card, 'Unplanned stop 1')
    await has(card, 'Idle 1')
    await has(card, '1 stop overrunning')
    await expect
      .element(
        card.getByRole('img', { name: '6 running, 1 unplanned stop, 2 planned stop, 1 idle' }),
      )
      .toBeVisible()
    await expect
      .element(card.getByRole('link', { name: 'See open stops' }))
      .toHaveAttribute('href', '#open-stops')
  })

  it('leaves out the overrun line without overrunning stops, and the link without the anchor', async () => {
    const screen = await show(async () => withStates({ overrunPlannedStops: 0 }), false)
    const card = screen.getByRole('region', { name: 'Work centers' })
    await has(card, '6 of 10 running')
    expect(card.element().textContent).not.toContain('overrunning')
    expect(card.element().textContent).not.toContain('See open stops')
  })

  it('counts several overrunning stops in the plural', async () => {
    const screen = await show(async () => withStates({ overrunPlannedStops: 2 }))
    await has(screen.getByRole('region', { name: 'Work centers' }), '2 stops overrunning')
  })

  // scenario: PlantCards / edge cases / no_context → one card, not 0%
  it('replaces the four cards with the no-context card, never showing 0%', async () => {
    const screen = await show(async () =>
      withOee({
        current: {
          status: 'no_context',
          oee: 0,
          availability: 0,
          productivity: 0,
          quality: 0,
          asOf: ASOF,
        },
        previous: null,
      }),
    )
    const card = screen.getByRole('region', { name: 'OEE: no context' })
    await has(card, 'No context')
    await has(card, 'No job order has run in this shift yet, so there is nothing to measure.')
    await has(card, 'This is not 0%')
    await has(screen.getByRole('region', { name: 'Work centers' }), '6 of 10 running')
    expect(screen.getByRole('region').elements()).toHaveLength(2)
    expect(document.body.textContent).not.toContain('0.0%')
  })

  // scenario: PlantCards / edge cases / oee null with states present
  it('keeps the work centers card and offers a retry when the OEE could not be loaded', async () => {
    const load = vi.fn(async () => plant({ oee: null }))
    const screen = await show(load)
    const card = screen.getByRole('region', { name: 'OEE could not be loaded' })
    await has(card, 'OEE could not be loaded')
    await has(screen.getByRole('region', { name: 'Work centers' }), '6 of 10 running')
    expect(screen.getByRole('region').elements()).toHaveLength(2)
    expect(load).toHaveBeenCalledTimes(1)
    await card.getByRole('button', { name: 'Retry' }).click()
    await expect.poll(() => load.mock.calls.length).toBe(2)
  })

  // scenario: PlantCards / edge cases / an error with two workCenterIds
  it('names the work centers left out of the OEE', async () => {
    const screen = await show(async () => leftOut(['a', 'b']))
    await has(screen.getByRole('region', { name: 'OEE', exact: true }), '2 work centers left out')
  })

  it('names one work center left out in the singular', async () => {
    const screen = await show(async () => leftOut(['a']))
    await has(screen.getByRole('region', { name: 'OEE', exact: true }), '1 work center left out')
  })

  // scenario: PlantCards / edge cases / loading → skeletons, no "0"
  it('shows skeletons and no figures while the plant loads', async () => {
    const screen = await show(() => new Promise<PlantAnswer>(() => {}))
    await expect
      .element(screen.getByRole('status', { name: 'Loading the plant figures…' }))
      .toBeVisible()
    expect(document.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThan(0)
    expect(document.body.textContent).not.toMatch(/\d/)
  })

  // Rulings 59 and 60: a factor without weight is not measured, never 0%
  it('shows a factor without weight as not measured, with an empty ring and no pill', async () => {
    const base = plant().data.oee as Oee
    const screen = await show(async () =>
      withOee({
        current: { ...base.current, productivity: null, quality: null },
        previous: { ...(base.previous as NonNullable<Oee['previous']>), productivity: null },
      }),
    )
    const productivity = screen.getByRole('region', { name: 'Productivity Not measured' })
    await has(productivity, '—')
    await has(productivity, 'Not measured')
    expect(productivity.element().textContent).not.toContain('%')
    expect(productivity.element().textContent).not.toContain('vs previous shift')
    await has(screen.getByRole('region', { name: 'Quality Not measured' }), '—')
    const card = screen.getByRole('region', { name: 'OEE', exact: true })
    await has(card, 'Biggest loss Availability')
    await has(screen.getByRole('region', { name: /^Availability 84.2%/ }), '▼2.1 vs previous shift')
  })

  it('names the biggest loss among the factors that are numbers', async () => {
    const base = plant().data.oee as Oee
    const screen = await show(async () =>
      withOee({
        current: { ...base.current, availability: 0.9, productivity: null, quality: 0.8 },
      }),
    )
    await has(screen.getByRole('region', { name: 'OEE', exact: true }), 'Biggest loss Quality')
  })

  it('shows an OEE that cannot be composed as not measured', async () => {
    const base = plant().data.oee as Oee
    const screen = await show(async () =>
      withOee({
        current: {
          ...base.current,
          oee: null,
          availability: 0,
          productivity: null,
          quality: null,
        },
        previous: null,
      }),
    )
    const card = screen.getByRole('region', { name: 'OEE', exact: true })
    await has(card, '—')
    await has(card, 'Not measured')
    await has(card, 'Biggest loss Availability')
    expect(card.element().textContent).not.toContain('%')
  })

  it('counts work centers without a product standard apart from those left out', async () => {
    const screen = await show(async () =>
      plant({
        errors: [
          {
            part: 'oee',
            code: 'monitoring.productivity_not_calculable',
            workCenterIds: ['a', 'b'],
            message: 'no product standard',
          },
          {
            part: 'oee',
            code: 'monitoring.productivity_not_calculable',
            workCenterIds: ['b'],
            message: 'no product standard',
          },
        ],
      }),
    )
    const card = screen.getByRole('region', { name: 'OEE', exact: true })
    await has(card, '2 work centers without a product standard')
    expect(card.element().textContent).not.toContain('left out')
  })

  it('speaks Turkish', async () => {
    const core = await signedIn()
    const screen = await renderInApp(<Cards load={async () => plant()} />, { core, language: 'tr' })
    await has(screen.getByRole('region', { name: 'OEE', exact: true }), 'Önceki vardiya')
    await has(
      screen.getByRole('region', { name: 'İş merkezleri' }),
      '10 iş merkezinden 6 çalışıyor',
    )
  })
})

describe('overview header', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  // The build's React Compiler caches what a component computes: the time to the shift end must
  // still follow the clock
  it('counts the time to the shift end down as the clock advances', async () => {
    const core = await signedIn()
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    const screen = await renderInApp(<OverviewHeader plant={plant()} canReadPlant />, { core })
    const line = () => screen.container.querySelector('p')?.textContent
    // polling would advance the fake clock itself, so read the text as it is
    expect(line()).toBe(
      'Morning shift 06:00–14:00 · Tuesday, December 1, 2026 · 3 h 05 min to shift end',
    )
    await vi.advanceTimersByTimeAsync(60_000)
    expect(line()).toBe(
      'Morning shift 06:00–14:00 · Tuesday, December 1, 2026 · 3 h 04 min to shift end',
    )
  })

  // scenario: PlantCards / happy path / one shift
  it('says the shift, its times, the date and the time to its end', async () => {
    const screen = await showHeader(plant())
    await expect.element(screen.getByRole('heading', { name: 'Overview' })).toBeVisible()
    await expect
      .element(
        screen.getByText(
          'Morning shift 06:00–14:00 · Tuesday, December 1, 2026 · 3 h 05 min to shift end',
          { exact: true },
        ),
      )
      .toBeVisible()
  })

  // scenario: PlantCards / happy path / two shifts
  it('names every shift with its times, then the date', async () => {
    const screen = await showHeader(
      plant({
        shifts: [
          SHIFT,
          {
            shiftId: 's2',
            name: 'Evening',
            startedAt: '2026-12-01T07:00:00.000Z',
            endsAt: '2026-12-01T15:00:00.000Z',
            workCenterCount: 4,
          },
        ],
      }),
    )
    await expect
      .element(
        screen.getByText('Morning 06:00–14:00 · Evening 10:00–18:00 · Tuesday, December 1, 2026', {
          exact: true,
        }),
      )
      .toBeVisible()
  })

  it('shows the date alone without the permission to read the plant', async () => {
    const screen = await showHeader(undefined, false)
    await expect
      .element(screen.getByText('Tuesday, December 1, 2026', { exact: true }))
      .toBeVisible()
  })

  it('shows the date alone while the plant has no shifts', async () => {
    const screen = await showHeader(plant({ shifts: null }))
    await expect
      .element(screen.getByText('Tuesday, December 1, 2026', { exact: true }))
      .toBeVisible()
  })
})
