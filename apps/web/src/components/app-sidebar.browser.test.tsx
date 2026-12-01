import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import { serveApi } from '../test/fake-api'
import { createTestCore, renderInApp } from '../test/render'
import { fakeToken, signIn } from '../test/session'
import { AppSidebar } from './app-sidebar'

const USER = 'sidebar-test-user'

function images(link: Element): HTMLImageElement[] {
  return [...link.querySelectorAll('img')]
}

async function loaded(image: HTMLImageElement) {
  await expect.poll(() => image.complete && image.naturalWidth > 0).toBe(true)
}

describe('AppSidebar brand', () => {
  beforeEach(() => localStorage.clear())
  afterEach(async () => {
    localStorage.clear()
    await page.viewport(414, 896)
  })

  // scenario: Web.brand / happy path / expanded sidebar: mark and wordmark as one link to /
  it('shows the mark and the EDMES wordmark as one link to / in the expanded sidebar', async () => {
    await page.viewport(1280, 900)
    const screen = await renderInApp(<AppSidebar userId={USER} />, { router: true })

    await expect.element(screen.getByRole('button', { name: 'Collapse menu' })).toBeVisible()
    const link = screen.getByRole('link', { name: 'EDMES' })
    await expect.element(link).toBeVisible()
    await expect.element(link).toHaveAttribute('href', '/')
    const [mark, wordmark, ...rest] = images(link.element())
    expect(rest).toEqual([])
    expect(mark?.getAttribute('alt')).toBe('')
    expect(wordmark?.getAttribute('alt')).toBe('EDMES')
    if (!mark || !wordmark) throw new Error('the brand link holds no images')
    await loaded(mark)
    await loaded(wordmark)
    // the mark is the square file, the wordmark the wide one
    expect(mark.naturalWidth).toBe(mark.naturalHeight)
    expect(wordmark.naturalWidth).toBeGreaterThan(wordmark.naturalHeight * 3)
  })

  // scenario: Web.brand / happy path / the rail shows the mark alone, a link to / named "EDMES"
  it('shows the mark alone in the rail, as a link to / named EDMES', async () => {
    await page.viewport(1000, 900)
    const screen = await renderInApp(<AppSidebar userId={USER} />, { router: true })

    await expect.element(screen.getByRole('button', { name: 'Expand menu' })).toBeVisible()
    const link = screen.getByRole('link', { name: 'EDMES' })
    await expect.element(link).toBeVisible()
    await expect.element(link).toHaveAttribute('href', '/')
    const all = images(link.element())
    expect(all).toHaveLength(1)
    const [mark] = all
    if (!mark) throw new Error('the rail link holds no image')
    expect(mark.getAttribute('alt')).toBe('')
    await loaded(mark)
    expect(mark.naturalWidth).toBe(mark.naturalHeight)
  })

  // scenario: Web.brand / constraints / files bundled with the app, no request leaves the origin
  it('loads both images from files bundled with the app, on its own origin', async () => {
    await page.viewport(1280, 900)
    const screen = await renderInApp(<AppSidebar userId={USER} />, { router: true })

    const link = screen.getByRole('link', { name: 'EDMES' })
    await expect.element(link).toBeVisible()
    const all = images(link.element())
    expect(all).toHaveLength(2)
    for (const image of all) {
      await loaded(image)
      const src = image.getAttribute('src') ?? ''
      expect(src).not.toMatch(/^[a-z][a-z0-9+.-]*:/i)
      expect(src.startsWith('//')).toBe(false)
      expect(new URL(image.src).origin).toBe(location.origin)
    }
    const elsewhere = performance
      .getEntriesByType('resource')
      .map(entry => entry.name)
      .filter(name => new URL(name).origin !== location.origin)
    expect(elsewhere).toEqual([])
  })
})

describe('AppSidebar active item', () => {
  beforeEach(() => localStorage.clear())
  afterEach(async () => {
    vi.restoreAllMocks()
    localStorage.clear()
    await page.viewport(414, 896)
  })

  async function renderAt(path: string, width = 1280) {
    serveApi(() => ({
      body: {
        data: {
          _id: '0123456789abcdef01234567',
          roles: [],
          workCenterIds: [],
          specialities: [],
          props: {},
        },
        meta: {
          plantTimezone: 'Europe/Istanbul',
          serverTime: new Date().toISOString(),
          permissions: ['accessWebApp', 'readPlantMetrics', 'readJobOrders'],
        },
      },
    }))
    const core = createTestCore()
    await signIn(core, fakeToken(new Date()))
    await page.viewport(width, 900)
    return renderInApp(<AppSidebar userId={USER} />, { core, router: true, path })
  }

  // scenario: Sidebar.active / happy path / on / the Overview is active
  it('marks Overview active on / and Live floor not', async () => {
    const screen = await renderAt('/')
    const overview = screen.getByRole('link', { name: 'Overview' })
    await expect.element(overview).toHaveAttribute('aria-current', 'page')
    await expect
      .element(screen.getByRole('link', { name: 'Live floor' }))
      .not.toHaveAttribute('aria-current')
  })

  // scenario: Sidebar.active / happy path / on /live-floor Live floor is active, Overview not
  it('marks Live floor active on /live-floor and Overview not', async () => {
    const screen = await renderAt('/live-floor')
    await expect
      .element(screen.getByRole('link', { name: 'Live floor' }))
      .toHaveAttribute('aria-current', 'page')
    await expect
      .element(screen.getByRole('link', { name: 'Overview' }))
      .not.toHaveAttribute('aria-current')
  })

  // the collapsed rail links a group by its first item, which for Monitoring is /
  it('marks the Monitoring rail link active on / and on /live-floor, not on /users', async () => {
    for (const [path, active] of [
      ['/', true],
      ['/live-floor', true],
      ['/users', false],
    ] as const) {
      const screen = await renderAt(path, 1000)
      const link = screen.getByRole('link', { name: 'Monitoring' })
      if (active) await expect.element(link).toHaveAttribute('aria-current', 'page')
      else await expect.element(link).not.toHaveAttribute('aria-current')
      screen.unmount()
    }
  })
})
