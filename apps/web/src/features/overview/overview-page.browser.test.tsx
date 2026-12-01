import { useAppCore } from '@mes/frontend/core'
import { type Section, workCentersOptions } from '@mes/frontend/data/performance/monitoring'
import type { WorkCenterEntry } from '@mes/frontend/data/performance/monitoring-types'
import { useQuery } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { unavailable } from '../../test/fake-api'
import { renderInApp } from '../../test/render'
import { OverviewPage, WorkCenters } from './overview-page'
import {
  has,
  monitoringRequests,
  rowEntry,
  serve,
  signedInCore,
  tenWorkCenters,
  URGENT_CODES,
} from './test-fixtures'

// The work centers part with request 1 asked for the given sections, as the page asks it
function WorkCentersWith(props: { include: Section[] }) {
  const { api } = useAppCore()
  const query = useQuery(workCentersOptions(api, { include: props.include }, { timer: false }))
  return <WorkCenters query={query} include={props.include} />
}

async function show() {
  const core = await signedInCore()
  return renderInApp(<OverviewPage range='currentShift' onRangeChange={() => {}} />, {
    core,
    router: true,
    path: '/',
  })
}

type Screen = Awaited<ReturnType<typeof show>>

const row = (screen: Screen, code: string) =>
  screen.getByRole('listitem', { name: new RegExp(`^Press ${code},`) })

// What the server answers to a holder of the job and stop permissions only
function jobAndTimeline(code: string): WorkCenterEntry {
  const { workCenterId, name, job, timeline } = rowEntry(code)
  return { workCenterId, code, name, job, timeline, errors: [] }
}

describe('overview page', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  // scenario: OverviewPage / happy path / a Viewer's requests
  it('asks a Viewer for the list, the eight most urgent rows, the plant and the chart, nothing else', async () => {
    const asked = serve()
    const screen = await show()
    await has(row(screen, 'INJ-03'), 'JO-INJ-03')
    await expect.element(screen.getByRole('region', { name: 'OEE', exact: true })).toBeVisible()
    await expect.element(screen.getByRole('region', { name: 'Open stops' })).toBeVisible()
    await expect.element(screen.getByRole('heading', { name: 'Overview' })).toBeVisible()
    await has(screen.getByRole('region', { name: 'Production', exact: true }), '10,620')

    const requests = monitoringRequests(asked)
    const list = requests.filter(
      request => request.path === '/monitoring/work-centers' && !request.query.has('workCenterIds'),
    )
    const rows = requests.filter(request => request.query.has('workCenterIds'))
    const plantRequests = requests.filter(request => request.path === '/monitoring/plant')
    expect(list).toHaveLength(1)
    expect(list[0]?.query.get('include')).toBe('state,stops')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.query.get('workCenterIds')).toBe(
      URGENT_CODES.map(code => `id-${code}`)
        .sort()
        .join(','),
    )
    expect(rows[0]?.query.get('include')).toBe(
      'shift,job,production,operators,oee,oeePrevious,timeline,signal',
    )
    expect(plantRequests).toHaveLength(1)
    const chartRequests = requests.filter(request => request.path === '/monitoring/production')
    expect(chartRequests).toHaveLength(1)
    expect(chartRequests[0]?.query.toString()).toBe('range=currentShift')
    expect(requests).toHaveLength(4)
  })

  // scenario: OverviewPage / authorization / no readPlantMetrics → no plant or production request,
  // no cards, no chart
  it('asks nothing of the plant and draws no plant parts without readPlantMetrics', async () => {
    const asked = serve({
      permissions: ['accessWebApp', 'readJobOrders', 'readUnplannedStops', 'readPlannedStops'],
      details: jobAndTimeline,
    })
    const screen = await show()
    await has(row(screen, 'INJ-03'), 'JO-INJ-03')
    const requests = monitoringRequests(asked)
    expect(requests.filter(request => request.path === '/monitoring/plant')).toHaveLength(0)
    expect(requests.filter(request => request.path === '/monitoring/production')).toHaveLength(0)
    expect(screen.getByRole('region', { name: 'Production' }).elements()).toHaveLength(0)
    const rows = requests.filter(request => request.query.has('workCenterIds'))
    expect(rows[0]?.query.get('include')).toBe('job,timeline')
    expect(screen.getByRole('region', { name: 'OEE', exact: true }).elements()).toHaveLength(0)
    expect(screen.getByRole('region', { name: 'Work centers' }).elements()).toHaveLength(0)
    const text = screen.container.textContent ?? ''
    expect(text).not.toContain('Plant OEE')
    expect(text).not.toContain('Could not load')
    expect(text).not.toContain('No operator')
    expect(text).not.toContain('Operators')
    expect(text).not.toMatch(/\d%/)
    await expect.element(screen.getByRole('region', { name: 'Open stops' })).toBeVisible()
  })

  // scenario: OverviewPage / authorization / user with no work center
  it('says no work center is assigned where the rows are, and keeps the cards', async () => {
    const asked = serve({ list: [] })
    const screen = await show()
    await expect
      .element(screen.getByText('No work centers are assigned to you', { exact: true }))
      .toBeVisible()
    await expect.element(screen.getByRole('region', { name: 'OEE', exact: true })).toBeVisible()
    expect(screen.getByRole('listitem').elements()).toHaveLength(0)
    expect(monitoringRequests(asked).filter(r => r.query.has('workCenterIds'))).toHaveLength(0)
    expect(screen.getByRole('region', { name: 'Open stops' }).elements()).toHaveLength(0)
  })

  it('shows an error with Try again where the rows are when the list fails, and keeps the cards', async () => {
    let failing = true
    serve({ listAnswer: () => (failing ? unavailable : undefined) })
    const screen = await show()
    await expect
      .element(screen.getByRole('alert').getByText('The work centers could not be loaded'))
      .toBeVisible()
    await expect.element(screen.getByRole('region', { name: 'OEE', exact: true })).toBeVisible()
    failing = false
    await screen.getByRole('button', { name: 'Try again' }).click()
    await has(row(screen, 'INJ-02'), 'JO-INJ-02')
  })

  // state and stops need the same two permissions today, so no permission set leaves stops out of
  // request 1; the case is built from the include the page computes and hands to its part
  it('draws no open stops when request 1 holds no stops section', async () => {
    const withoutStops = tenWorkCenters().map(({ stops: _stops, ...entry }) => entry)
    const asked = serve({ list: withoutStops })
    const core = await signedInCore()
    const screen = await renderInApp(<WorkCentersWith include={['state']} />, {
      core,
      router: true,
      path: '/',
    })
    await has(row(screen, 'INJ-03'), 'JO-INJ-03')
    expect(monitoringRequests(asked)[0]?.query.get('include')).toBe('state')
    expect(screen.getByRole('region', { name: 'Open stops' }).elements()).toHaveLength(0)
    expect(screen.container.textContent).not.toContain('No open stops')
  })

  it('draws the open stops when request 1 holds the stops section', async () => {
    serve()
    const core = await signedInCore()
    const screen = await renderInApp(<WorkCentersWith include={['state', 'stops']} />, {
      core,
      router: true,
      path: '/',
    })
    await expect.element(screen.getByRole('region', { name: 'Open stops' })).toBeVisible()
  })

  it('shows skeleton rows, no numbers, while the list loads', async () => {
    serve({ listAnswer: () => new Promise<never>(() => {}) })
    const screen = await show()
    await expect
      .element(screen.getByRole('status', { name: 'Loading work centers…' }))
      .toBeVisible()
    expect(screen.getByRole('listitem').elements()).toHaveLength(0)
  })
})
