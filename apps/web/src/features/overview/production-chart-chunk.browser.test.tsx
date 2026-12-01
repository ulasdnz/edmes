import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderInApp } from '../../test/render'
import { OverviewPage } from './overview-page'
import { has, serve, signedInCore } from './test-fixtures'

// The chart's own chunk cannot be fetched: a tab opened before an upgrade asks for a chunk the
// server no longer has, or the network drops the request. Every import of it rejects.
vi.mock('./production-chart-canvas', () => {
  throw new TypeError('Failed to fetch dynamically imported module')
})

describe('production chart without its chunk', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('shows the error with Try again in the chart card and keeps the rest of the page up', async () => {
    serve()
    const screen = await renderInApp(
      <OverviewPage range='currentShift' onRangeChange={() => {}} />,
      { core: await signedInCore(), router: true, path: '/' },
    )
    const production = screen.getByRole('region', { name: 'Production', exact: true })
    const alert = production.getByRole('alert')
    // The first chart of a run asks Vite for the chunk first
    await expect.element(alert, { timeout: 10_000 }).toBeVisible()
    await has(alert, 'The production chart could not be loaded')
    await has(alert, 'The chart could not be loaded from the server.')
    await has(production, 'Produced10,620')
    await expect.element(screen.getByRole('region', { name: 'OEE', exact: true })).toBeVisible()
    await has(screen.getByRole('listitem', { name: /^Press INJ-03,/ }), 'JO-INJ-03')
    expect(production.getByRole('img').elements()).toHaveLength(0)

    // Try again mounts a new attempt; this one fails too, and the page still stands
    const failed = alert.element()
    await alert.getByRole('button', { name: 'Try again' }).click()
    await expect.poll(() => alert.query()).not.toBe(failed)
    await expect.element(alert, { timeout: 10_000 }).toBeVisible()
    await has(alert, 'The chart could not be loaded from the server.')
    await expect.element(screen.getByRole('region', { name: 'OEE', exact: true })).toBeVisible()
    await has(production, 'Produced10,620')
  })
})
