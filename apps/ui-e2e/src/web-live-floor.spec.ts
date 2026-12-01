import { expect, signInToWeb, test } from './fixtures'
import { startJobOrderOn } from './seed'

test.describe('the live floor', () => {
  test('lists the work centers, filters by state and follows a job order', async ({
    page,
    request,
    seed,
    monitoring,
  }) => {
    await signInToWeb(page, monitoring.user, '/live-floor')
    await expect(page.getByRole('heading', { name: 'Live floor', level: 1 })).toBeVisible()
    await expect(page.locator('[data-slot="connection-indicator"]')).toHaveText('Live')

    const tiles = page.getByRole('main').locator('article')
    await expect(tiles).toHaveCount(10)
    for (const [index, workCenter] of monitoring.workCenters.entries()) {
      await expect(tiles.nth(index)).toContainText(workCenter.code)
    }

    await page.getByRole('button', { name: /^Idle/ }).click()
    await expect(page).toHaveURL(/[?&]state=idle/)
    const idle = monitoring.workCenters.slice(monitoring.running)
    await expect(tiles).toHaveCount(idle.length)
    for (const [index, workCenter] of idle.entries()) {
      await expect(tiles.nth(index)).toContainText(workCenter.code)
    }

    await page.reload()
    await expect(page).toHaveURL(/[?&]state=idle/)
    await expect(page.getByRole('button', { name: /^Idle/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    await expect(tiles).toHaveCount(idle.length)

    await page.getByRole('button', { name: /^All/ }).click()
    await expect(tiles).toHaveCount(10)
    const target = monitoring.workCenters[monitoring.running]
    if (!target) throw new Error('the seed has no idle work center')
    const tile = tiles.filter({ hasText: target.code })
    await expect(tile).toContainText('Idle')

    const { code } = await startJobOrderOn(request, seed.admin.token, {
      workCenterId: target._id,
      productId: target.productId,
    })
    await expect(tile).toContainText('Running', { timeout: 5000 })
    await expect(tile).toContainText(code, { timeout: 5000 })
  })
})
