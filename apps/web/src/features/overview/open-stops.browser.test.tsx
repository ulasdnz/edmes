import type { WorkCenterEntry } from '@mes/frontend/data/performance/monitoring-types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderInApp } from '../../test/render'
import { OpenStops } from './open-stops'
import { has, listEntry, planned, serve, signedInCore, unplanned } from './test-fixtures'

async function show(entries: WorkCenterEntry[], language: 'en' | 'tr' = 'en') {
  serve({ list: entries })
  const core = await signedInCore()
  return renderInApp(<OpenStops entries={entries} />, { core, language })
}

// The canvas's three open stops, given out of order
function canvasStops(): WorkCenterEntry[] {
  return [
    listEntry(
      'INJ-04',
      'planned_stop',
      '07:35',
      planned('07:35', '08:13', 'Mold change', 'template'),
    ),
    listEntry('INJ-01', 'running', '06:43'),
    listEntry('ASM-01', 'planned_stop', '07:28', planned('07:28', '07:43', 'Break', 'scheduled')),
    listEntry('INJ-02', 'unplanned_stop', '07:41', unplanned('07:41', null)),
  ]
}

const bodyRows = (screen: Awaited<ReturnType<typeof show>>) =>
  screen.getByRole('table', { name: 'Open stops' }).getByRole('row').elements().slice(1)

describe('open stops', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  // scenario: OpenStops / happy path / header and order
  it('counts the open stops and lists them most urgent first', async () => {
    const screen = await show(canvasStops())
    const section = screen.getByRole('region', { name: 'Open stops' })
    await expect.element(section).toHaveAttribute('id', 'open-stops')
    await expect
      .element(section.getByText('1 unplanned · 2 planned', { exact: true }))
      .toBeVisible()
    const headers = screen
      .getByRole('columnheader')
      .elements()
      .map(header => header.textContent)
    expect(headers).toEqual([
      'Work center',
      'Type',
      'Reason',
      'Source',
      'Started',
      'Elapsed',
      'Planned end',
    ])
    expect(bodyRows(screen).map(row => row.textContent?.match(/[A-Z]{3}-\d\d/)?.[0])).toEqual([
      'INJ-02',
      'ASM-01',
      'INJ-04',
    ])
  })

  // scenario: OpenStops / happy path / run_mode without reason → Machine-detected, No reason yet
  it('says a machine-detected stop has no reason yet', async () => {
    const screen = await show(canvasStops())
    const row = screen.getByRole('row', { name: /INJ-02/ })
    await has(row, 'Press INJ-02')
    await has(row, 'Unplanned stop')
    await has(row, 'No reason yet')
    await has(row, 'Machine-detected')
    await has(row, '10:41')
    await expect.poll(() => row.element().textContent).toMatch(/14 min \d\d s/)
    expect(row.element().querySelector('[data-shape="octagon"]')).not.toBeNull()
  })

  // scenario: OpenStops / happy path / overrun and time left
  it('says how long a planned stop overran or how long it has left', async () => {
    const screen = await show(canvasStops())
    const overrun = screen.getByRole('row', { name: /ASM-01/ })
    await has(overrun, 'Break')
    await has(overrun, 'Scheduled')
    await has(overrun, '10:28')
    await has(overrun, '10:43')
    await expect.element(overrun.getByText('Overrun by 12 min', { exact: true })).toBeVisible()
    const left = screen.getByRole('row', { name: /INJ-04/ })
    await has(left, 'Mold change')
    await has(left, 'Template')
    await has(left, '11:13')
    await expect.element(left.getByText('18 min left', { exact: true })).toBeVisible()
    expect(overrun.element().querySelector('[data-shape="pause"]')).not.toBeNull()
  })

  it('names every source of a stop', async () => {
    const screen = await show([
      listEntry('A-01', 'unplanned_stop', '07:41', unplanned('07:41', null, 'run_mode')),
      listEntry(
        'A-02',
        'unplanned_stop',
        '07:42',
        unplanned('07:42', { id: 'r1', name: 'Jam' }, 'manual'),
      ),
      listEntry('A-03', 'planned_stop', '07:30', planned('07:30', '08:30', 'Break', 'scheduled')),
      listEntry('A-04', 'planned_stop', '07:31', planned('07:31', '08:30', 'Setup', 'converted')),
      listEntry('A-05', 'planned_stop', '07:32', planned('07:32', '08:30', 'Clean', 'template')),
    ])
    const sources: Record<string, string> = {
      'A-01': 'Machine-detected',
      'A-02': 'Manual',
      'A-03': 'Scheduled',
      'A-04': 'Converted',
      'A-05': 'Template',
    }
    for (const [code, source] of Object.entries(sources)) {
      await has(screen.getByRole('row', { name: new RegExp(code) }), source)
    }
    await has(screen.getByRole('row', { name: /A-02/ }), 'Jam')
  })

  // scenario: OpenStops / happy path / no open stop → "No open stops"; no action buttons
  it('says there is no open stop', async () => {
    const screen = await show([listEntry('INJ-01', 'running', '06:43')])
    await expect.element(screen.getByText('No open stops', { exact: true })).toBeVisible()
    expect(screen.getByRole('table').elements()).toHaveLength(0)
  })

  it('offers no action in any row', async () => {
    const screen = await show(canvasStops())
    await expect.element(screen.getByRole('table', { name: 'Open stops' })).toBeVisible()
    expect(screen.getByRole('button').elements()).toHaveLength(0)
    expect(screen.getByRole('link').elements()).toHaveLength(0)
  })

  it('reads in Turkish', async () => {
    const screen = await show(canvasStops(), 'tr')
    await expect.element(screen.getByText('1 plansız · 2 planlı', { exact: true })).toBeVisible()
    await has(screen.getByRole('row', { name: /INJ-02/ }), 'Henüz sebep yok')
    await has(screen.getByRole('row', { name: /ASM-01/ }), '12 dk aştı')
    await has(screen.getByRole('row', { name: /INJ-04/ }), '18 dk kaldı')
  })
})
