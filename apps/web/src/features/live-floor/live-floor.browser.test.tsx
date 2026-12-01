import type { WorkCenterEntry } from '@mes/frontend/data/performance/monitoring-types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type ApiAnswer, type ApiRequest, serveApi, unavailable } from '../../test/fake-api'
import { createTestCore, renderInApp } from '../../test/render'
import { fakeToken, signIn } from '../../test/session'
import { LiveFloorPage } from './live-floor-page'

const ALL_PERMISSIONS = [
  'accessWebApp',
  'readUnplannedStops',
  'readPlannedStops',
  'readJobOrders',
  'readProductionAdjustments',
  'readOperators',
  'readOee',
]

const ME = {
  _id: '0123456789abcdef01234567',
  roles: [],
  workCenterIds: [],
  specialities: [],
  props: {},
}

const NOW = '2026-12-01T07:55:00.000Z'
const ASOF = '2026-12-01T07:41:00.000Z'

type StateValue = 'running' | 'unplanned_stop' | 'planned_stop' | 'idle'

function entry(code: string, overrides: Partial<WorkCenterEntry> = {}): WorkCenterEntry {
  return {
    workCenterId: `id-${code}`,
    code,
    name: `Press ${code}`,
    state: { value: 'running', since: '2026-12-01T07:30:00.000Z', asOf: ASOF },
    job: {
      jobOrderId: `j-${code}`,
      code: `JO-${code}`,
      productId: 'p1',
      productCode: 'P1',
      productName: 'Cap 30',
      uom: 'pcs',
      targetQuantity: 24000,
      plannedStartAt: null,
      dueAt: null,
      startTime: '2026-12-01T03:30:00.000Z',
    },
    production: {
      produced: 18400,
      good: 18000,
      scrap: 400,
      adjustments: 0,
      expected: 20000,
      plannedSeconds: 20000,
      jobProduced: 18400,
      pace: 'on_pace',
      speed: null,
      asOf: ASOF,
    },
    operators: [{ operatorId: 'o1', name: 'Burak Çelik', checkedInAt: '2026-12-01T03:00:00.000Z' }],
    oee: {
      status: 'ok',
      oee: 0.782,
      availability: 0.9,
      productivity: 0.9,
      quality: 0.97,
      asOf: ASOF,
    },
    errors: [],
    ...overrides,
  }
}

function tenWorkCenters(): WorkCenterEntry[] {
  const stopped = (code: string, value: StateValue) =>
    entry(code, { state: { value, since: '2026-12-01T07:40:00.000Z', asOf: ASOF } })
  return [
    entry('INJ-06'),
    entry('INJ-05'),
    entry('INJ-04'),
    stopped('INJ-02', 'unplanned_stop'),
    entry('INJ-10', {
      state: { value: 'idle', since: '2026-12-01T06:54:00.000Z', asOf: ASOF },
      job: null,
      production: null,
      operators: [],
    }),
    stopped('INJ-03', 'planned_stop'),
    entry('INJ-01'),
    entry('INJ-07'),
    stopped('INJ-08', 'planned_stop'),
    entry('INJ-09'),
  ]
}

const SHIFT = {
  shiftId: 's1',
  name: 'Morning',
  startedAt: '2026-12-01T03:00:00.000Z',
  endsAt: '2026-12-01T11:00:00.000Z',
  workCenterCount: 10,
}

function serve(
  data: WorkCenterEntry[],
  options: {
    permissions?: string[]
    shifts?: (typeof SHIFT)[] | null
    workCenters?: (request: ApiRequest) => ApiAnswer | Promise<ApiAnswer>
  } = {},
) {
  const permissions = options.permissions ?? ALL_PERMISSIONS
  const meta = {
    serverTime: NOW,
    ...(options.shifts === undefined ? {} : { shifts: options.shifts }),
  }
  return serveApi(request => {
    if (request.path === '/monitoring/work-centers') {
      return options.workCenters?.(request) ?? { body: { data, meta } }
    }
    return {
      body: {
        data: ME,
        meta: { plantTimezone: 'Europe/Istanbul', serverTime: NOW, permissions },
      },
    }
  })
}

async function show(
  props: { state?: StateValue; onStateChange?: (state?: StateValue) => void } = {},
  language: 'en' | 'tr' = 'en',
) {
  const core = createTestCore()
  await signIn(core, fakeToken(new Date()))
  return renderInApp(
    <LiveFloorPage state={props.state} onStateChange={props.onStateChange ?? (() => {})} />,
    { core, language },
  )
}

// The tile's text with its blocks run together: the layout decides where one cell ends, the test
// only says what the tile must tell
const squash = (text: string | null) => (text ?? '').replace(/\s+/g, '')

async function has(tile: { element(): Element }, expected: string) {
  await expect.poll(() => squash(tile.element().textContent)).toContain(squash(expected))
}

const monitoringRequests = (asked: ApiRequest[]) =>
  asked.filter(request => request.path === '/monitoring/work-centers')

describe('live floor', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  // scenario: LiveFloor / happy path / one request without workCenterIds for a Viewer
  it('asks once for the five sections, without work center ids', async () => {
    const asked = serve(tenWorkCenters(), { shifts: [SHIFT] })
    const screen = await show()
    await expect.element(screen.getByRole('article', { name: /INJ-01/ })).toBeVisible()
    const requests = monitoringRequests(asked)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.query.get('include')).toBe('state,job,production,operators,oee')
    expect(requests[0]?.query.has('workCenterIds')).toBe(false)
  })

  // scenario: LiveFloor / happy path / tiles in code order with INJ-01's figures
  it('draws the tiles in code order with the canvas figures', async () => {
    serve(tenWorkCenters(), { shifts: [SHIFT] })
    const screen = await show()
    await expect.element(screen.getByRole('article', { name: /INJ-01/ })).toBeVisible()
    const codes = screen
      .getByRole('article')
      .elements()
      .map(
        element =>
          document
            .getElementById(element.getAttribute('aria-labelledby') ?? '')
            ?.textContent?.match(/INJ-\d\d/)?.[0],
      )
    expect(codes).toEqual([
      'INJ-01',
      'INJ-02',
      'INJ-03',
      'INJ-04',
      'INJ-05',
      'INJ-06',
      'INJ-07',
      'INJ-08',
      'INJ-09',
      'INJ-10',
    ])
    const tile = screen.getByRole('article', { name: /INJ-01/ })
    await has(tile, 'Press INJ-01')
    await has(tile, 'JO-INJ-01')
    await has(tile, 'Cap 30')
    await has(tile, '18,400 / 24,000 pcs')
    await has(tile, '77%')
    await has(tile, 'Produced this shift 18,400 pcs')
    await has(tile, 'Shift OEE 78.2%')
    await has(tile, 'Burak Çelik')
    await has(tile, 'BÇ')
    await expect
      .element(screen.getByRole('article', { name: /INJ-01, Running \d+ min/ }))
      .toBeVisible()
  })

  // The tile's name says how long its state has lasted; under the build's React Compiler it must
  // follow the clock
  it('keeps a tile named by how long its state has lasted as the clock advances', async () => {
    serve([entry('INJ-01')])
    const core = createTestCore()
    await signIn(core, fakeToken(new Date()))
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    const screen = await renderInApp(<LiveFloorPage onStateChange={() => {}} />, { core })
    await expect
      .element(
        screen.getByRole('article', { name: /^Press INJ-01 INJ-01, Running 25 min \d\d s$/ }),
      )
      .toBeVisible()
    await vi.advanceTimersByTimeAsync(60_000)
    await expect
      .element(
        screen.getByRole('article', { name: /^Press INJ-01 INJ-01, Running 26 min \d\d s$/ }),
      )
      .toBeVisible()
  })

  // scenario: LiveFloor / happy path / the header line
  it('summarises the floor in the header', async () => {
    serve(tenWorkCenters(), { shifts: [SHIFT] })
    const screen = await show()
    await expect
      .element(
        screen.getByText('10 work centers · Morning 06:00–14:00 · shift OEE updated 10:41', {
          exact: true,
        }),
      )
      .toBeVisible()
  })

  // scenario: LiveFloor / edge cases / no meta.shifts → header without a shift part
  it.each([
    [undefined],
    [null],
  ])('leaves the shift out of the header when shifts is %s', async shifts => {
    serve(tenWorkCenters(), { shifts })
    const screen = await show()
    await expect
      .element(screen.getByText('10 work centers · shift OEE updated 10:41', { exact: true }))
      .toBeVisible()
  })

  // scenario: LiveFloor / happy path / speed tile
  it('shows the speed with its unit, or the number alone without one', async () => {
    const withSpeed = (code: string, unit: string | null) =>
      entry(code, {
        production: {
          ...(entry(code).production as NonNullable<WorkCenterEntry['production']>),
          speed: { value: 12.4, occurredAt: ASOF, unit },
        },
      })
    serve([withSpeed('EXT-01', 'm/min'), withSpeed('EXT-02', null)])
    const screen = await show()
    await has(screen.getByRole('article', { name: /EXT-01/ }), 'Speed 12.4 m/min')
    const bare = screen.getByRole('article', { name: /EXT-02/ })
    await has(bare, 'Speed 12.4')
    const text = bare.element().textContent ?? ''
    expect(squash(text)).toContain('Speed12.4ShiftOEE')
    expect(text).not.toContain('m/min')
    expect(text).not.toContain('Produced this shift')
  })

  // scenario: LiveFloor / happy path / chips count and filter
  it('counts the states in the chips and reports the chosen one', async () => {
    serve(tenWorkCenters())
    const onStateChange = vi.fn()
    const screen = await show({ onStateChange })
    await expect.element(screen.getByRole('button', { name: 'All 10' })).toBeVisible()
    await expect.element(screen.getByRole('button', { name: 'Running 6' })).toBeVisible()
    await expect.element(screen.getByRole('button', { name: 'Unplanned stop 1' })).toBeVisible()
    await expect.element(screen.getByRole('button', { name: 'Planned stop 2' })).toBeVisible()
    await expect.element(screen.getByRole('button', { name: 'Idle 1' })).toBeVisible()
    await expect
      .element(screen.getByRole('button', { name: 'All 10' }))
      .toHaveAttribute('aria-pressed', 'true')
    await screen.getByRole('button', { name: 'Idle 1' }).click()
    expect(onStateChange).toHaveBeenCalledExactlyOnceWith('idle')
  })

  it('clears the filter from All', async () => {
    serve(tenWorkCenters())
    const onStateChange = vi.fn()
    const screen = await show({ state: 'idle', onStateChange })
    await screen.getByRole('button', { name: 'All 10' }).click()
    expect(onStateChange).toHaveBeenCalledExactlyOnceWith(undefined)
  })

  it('shows only the chosen state, with its chip pressed and the others counted', async () => {
    serve(tenWorkCenters())
    const screen = await show({ state: 'idle' })
    await expect.element(screen.getByRole('article', { name: /INJ-10/ })).toBeVisible()
    expect(screen.getByRole('article').elements()).toHaveLength(1)
    await expect
      .element(screen.getByRole('button', { name: 'Idle 1' }))
      .toHaveAttribute('aria-pressed', 'true')
    await expect.element(screen.getByRole('button', { name: 'Running 6' })).toBeVisible()
  })

  // scenario: LiveFloor / happy path / idle tile with state.since
  it('says an idle tile has no job and when the last one ended', async () => {
    serve(tenWorkCenters())
    const screen = await show()
    const tile = screen.getByRole('article', { name: /INJ-10/ })
    await has(tile, 'No job running')
    await has(tile, 'Last job ended 09:54')
    await has(tile, 'No target while idle')
    await has(tile, 'No operator checked in')
  })

  // scenario: LiveFloor / edge cases / no_context → "No context", never 0%
  it.each([
    [
      'an oee status no_context',
      entry('NC-01', {
        oee: {
          status: 'no_context',
          oee: 0,
          availability: 0,
          productivity: 0,
          quality: 0,
          asOf: ASOF,
        },
      }),
    ],
    [
      'a monitoring.no_context error',
      entry('NC-01', {
        oee: null,
        errors: [{ section: 'oee', code: 'monitoring.no_context', message: 'no context' }],
      }),
    ],
  ])('shows No context for %s', async (_name, noContext) => {
    serve([noContext])
    const screen = await show()
    const tile = screen.getByRole('article', { name: /NC-01/ })
    await has(tile, 'Shift OEE No context')
    expect(tile.element().textContent).not.toContain('0.0%')
  })

  it('says Not calculable for an OEE that cannot be calculated', async () => {
    serve([
      entry('NC-02', {
        oee: {
          status: 'not_calculable',
          oee: 0,
          availability: 0,
          productivity: 0,
          quality: 0,
          asOf: ASOF,
        },
      }),
    ])
    const screen = await show()
    await has(screen.getByRole('article', { name: /NC-02/ }), 'Shift OEE Not calculable')
  })

  // scenario: LiveFloor / edge cases / job started after production.asOf → skeleton
  it('shows a skeleton, not a number, while the job figures are not current', async () => {
    const base = entry('SK-01')
    serve([
      {
        ...base,
        job: {
          ...(base.job as NonNullable<WorkCenterEntry['job']>),
          startTime: '2026-12-01T07:50:00.000Z',
        },
      },
    ])
    const screen = await show()
    const tile = screen.getByRole('article', { name: /SK-01/ })
    await has(tile, 'JO-SK-01')
    expect(tile.element().querySelector('[data-slot="skeleton"]')).not.toBeNull()
    expect(tile.element().textContent).not.toContain('18,400 / 24,000')
    expect(tile.element().textContent).not.toContain('0 / 24,000')
  })

  // scenario: LiveFloor / edge cases / section_unavailable → "Could not load", others shown
  it('says Could not load in place of a section that failed, and shows the rest', async () => {
    serve([
      entry('ER-01', {
        oee: null,
        errors: [{ section: 'oee', code: 'monitoring.section_unavailable', message: 'down' }],
      }),
    ])
    const screen = await show()
    const tile = screen.getByRole('article', { name: /ER-01/ })
    await has(tile, 'Shift OEE Could not load')
    await has(tile, '18,400 / 24,000 pcs')
    await has(tile, 'Burak Çelik')
  })

  // scenario: LiveFloor / authorization / readJobOrders only → include=job, nothing from other sections
  it('asks only for the permitted sections and draws nothing for the others', async () => {
    const jobOnly = entry('JO-01')
    const asked = serve(
      [
        {
          workCenterId: jobOnly.workCenterId,
          code: jobOnly.code,
          name: jobOnly.name,
          job: jobOnly.job,
          errors: [],
        },
      ],
      { permissions: ['accessWebApp', 'readJobOrders'] },
    )
    const screen = await show()
    const tile = screen.getByRole('article', { name: /JO-01/ })
    await expect.element(tile).toBeVisible()
    expect(monitoringRequests(asked)[0]?.query.get('include')).toBe('job')
    const text = tile.element().textContent ?? ''
    expect(text).toContain('JO-JO-01')
    expect(text).not.toContain('Shift OEE')
    expect(text).not.toContain('Produced this shift')
    expect(text).not.toContain('Could not load')
    expect(text).not.toContain('No operator')
    expect(text).not.toContain('No job running')
    expect(screen.getByRole('button', { name: /^All/ }).elements()).toHaveLength(0)
    expect(screen.container.textContent).not.toContain('Could not load')
  })

  // scenario: LiveFloor / edge cases / empty list
  it('says no work center is assigned for an empty list', async () => {
    serve([])
    const screen = await show()
    await expect.element(screen.getByText('No work centers are assigned to you')).toBeVisible()
  })

  // scenario: LiveFloor / edge cases / request failure → page error with Try again
  it('shows a page error with Try again when the request fails, and loads on retry', async () => {
    let failing = true
    serve(tenWorkCenters(), {
      workCenters: () =>
        failing ? unavailable : { body: { data: tenWorkCenters(), meta: { serverTime: NOW } } },
    })
    const screen = await show()
    await expect.element(screen.getByRole('alert')).toBeVisible()
    failing = false
    await screen.getByRole('button', { name: 'Try again' }).click()
    await expect.element(screen.getByRole('article', { name: /INJ-01/ })).toBeVisible()
  })

  it('shows skeleton tiles, no numbers, while loading', async () => {
    serve([], { workCenters: () => new Promise<never>(() => {}) })
    const screen = await show()
    await expect
      .element(screen.getByRole('status', { name: 'Loading work centers…' }))
      .toBeVisible()
    expect(screen.container.querySelector('[data-slot="skeleton"]')).not.toBeNull()
    expect(screen.getByRole('article').elements()).toHaveLength(0)
  })

  it('names the tiles in Turkish', async () => {
    serve([entry('INJ-01')])
    const screen = await show({}, 'tr')
    const tile = screen.getByRole('article', { name: /INJ-01, Çalışıyor/ })
    await has(tile, 'Vardiya OEE')
    await has(tile, 'Bu vardiyada üretilen')
  })
  // scenario: LiveFloor / authorization / none of the five sections → no-permission state, no request
  it('says there is no access and asks nothing without any of the five sections', async () => {
    const asked = serve(tenWorkCenters(), { permissions: ['accessWebApp', 'readSchedules'] })
    const screen = await show()
    await expect.element(screen.getByText('You don’t have access to Live floor')).toBeVisible()
    expect(monitoringRequests(asked)).toHaveLength(0)
  })

  it('ignores a state filter in the address when the state section is not permitted', async () => {
    const jobOnly = entry('JO-01')
    serve(
      [
        {
          workCenterId: jobOnly.workCenterId,
          code: jobOnly.code,
          name: jobOnly.name,
          job: jobOnly.job,
          errors: [],
        },
      ],
      {
        permissions: ['accessWebApp', 'readJobOrders'],
      },
    )
    const screen = await show({ state: 'running' })
    await expect.element(screen.getByRole('article', { name: /JO-01/ })).toBeVisible()
  })

  it.each([
    ['en', 'No work centers in this state', 'Idle 0'],
    ['tr', 'Bu durumda iş merkezi yok', 'Boşta 0'],
  ] as const)('keeps the chips and says so when no work center is in the chosen state (%s)', async (language, line, chip) => {
    serve([entry('INJ-01')])
    const onStateChange = vi.fn()
    const screen = await show({ state: 'idle', onStateChange }, language)
    await expect.element(screen.getByText(line)).toBeVisible()
    expect(screen.getByRole('article').elements()).toHaveLength(0)
    await screen.getByRole('button', { name: chip }).click()
    expect(onStateChange).toHaveBeenCalledExactlyOnceWith('idle')
  })
})
