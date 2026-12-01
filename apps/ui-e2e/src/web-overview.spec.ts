import { expect, signInToWeb, test } from './fixtures'
import { openUnplannedStop } from './seed'

test.describe('the overview', () => {
  test('shows the plant, and an unplanned stop reaches it without a reload', async ({
    page,
    request,
    seed,
    monitoring,
  }) => {
    await signInToWeb(page, monitoring.user, '/')
    await expect(page.getByRole('heading', { name: 'Overview', level: 1 })).toBeVisible()
    await expect(page.locator('[data-slot="connection-indicator"]')).toHaveText('Live')

    await expect(
      page
        .getByRole('region', { name: 'OEE', exact: true })
        .or(page.getByRole('region', { name: 'OEE: no context' })),
    ).toBeVisible()
    await expect(page.getByRole('region', { name: 'Work centers', exact: true })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Production', exact: true })).toBeVisible()

    const rows = page.getByRole('main').locator('li[aria-labelledby]')
    await expect(rows).toHaveCount(8)
    await expect(
      page.getByRole('link', { name: 'View all 10 work centers on Live floor' }),
    ).toBeVisible()

    const target = monitoring.workCenters[monitoring.running - 1]
    if (!target) throw new Error('the seed has no running work center')
    const stops = page.getByRole('table', { name: 'Open stops' })
    await expect(stops.getByText(target.name)).toHaveCount(0)

    const reads: string[] = []
    page.on('request', r => {
      const url = new URL(r.url())
      if (url.pathname === '/api/v1/monitoring/work-centers') reads.push(r.url())
    })
    await openUnplannedStop(request, seed.admin.token, target._id)

    await expect(rows.first()).toContainText(target.name, { timeout: 5000 })
    await expect(rows.first()).toContainText('Unplanned stop', { timeout: 5000 })
    const stopRow = stops.getByRole('row').filter({ hasText: target.name })
    await expect(stopRow).toContainText('No reason yet', { timeout: 5000 })

    expect(reads.length).toBeGreaterThan(0)
    for (const url of reads) {
      expect(new URL(url).searchParams.get('workCenterIds'), url).toBeTruthy()
    }
  })
})
