import { afterEach, describe, expect, it, vi } from 'vitest'
import { serveApi } from '../../test/fake-api'
import { createTestCore, renderInApp } from '../../test/render'
import { fakeToken, signIn } from '../../test/session'
import { ConnectionBanner } from './connection-banner'
import { Elapsed } from './elapsed'

const ME = {
  _id: '0123456789abcdef01234567',
  roles: [],
  workCenterIds: [],
  specialities: [],
  props: {},
}

function meta() {
  return {
    plantTimezone: 'Europe/Istanbul',
    serverTime: new Date().toISOString(),
    permissions: ['accessWebApp'],
  }
}

describe('Elapsed', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  // scenario: Elapsed and ConnectionBanner / happy path / advances one second per tick
  it('advances one second per tick on the server clock', async () => {
    serveApi(() => ({ body: { data: ME, meta: meta() } }))
    const core = createTestCore()
    await signIn(core, fakeToken(new Date()))
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    const clock = core.session.getState().serverClock
    if (!clock) throw new Error('the session has no server clock')
    // half a second over, so the frozen clock's sub-second skew cannot move the shown second
    const since = new Date(clock.now().getTime() - 847_500).toISOString()
    const screen = await renderInApp(<Elapsed since={since} />, { core })

    // polling would advance the fake clock itself, so read the text as it is
    expect(screen.container.textContent).toBe('14 min 07 s')
    await vi.advanceTimersByTimeAsync(1000)
    expect(screen.container.textContent).toBe('14 min 08 s')
    await vi.advanceTimersByTimeAsync(3000)
    expect(screen.container.textContent).toBe('14 min 11 s')
  })

  it('runs one shared ticker, and none once nothing shows it', async () => {
    serveApi(() => ({ body: { data: ME, meta: meta() } }))
    const core = createTestCore()
    await signIn(core, fakeToken(new Date()))
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    const now = new Date().toISOString()
    const screen = await renderInApp(
      <>
        <Elapsed since={now} />
        <Elapsed since={now} />
      </>,
      { core },
    )
    expect(screen.container.textContent).toBe('0 s0 s')
    expect(vi.getTimerCount()).toBe(1)
    await screen.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('ConnectionBanner', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  // scenario: Elapsed and ConnectionBanner / happy path / offline shows the banner and Retry now
  it('shows the banner with Retry now while offline and retries on click', async () => {
    let up = true
    serveApi(() => (up ? { body: { data: ME, meta: meta() } } : 'network-error'))
    const core = createTestCore()
    await signIn(core, fakeToken(new Date()))
    const retry = vi.spyOn(core.realtime, 'retryNow')
    const screen = await renderInApp(<ConnectionBanner />, { core })

    up = false
    await core.session.refresh()
    await expect.element(screen.getByText(/No live connection since \d\d:\d\d\./)).toBeVisible()
    await expect.element(screen.getByText(/Values below are frozen/)).toBeVisible()
    await screen.getByRole('button', { name: 'Retry now' }).click()
    expect(retry).toHaveBeenCalledOnce()
  })

  // The browser cannot host the Socket.io server, so a recovered session stays "reconnecting": the
  // banner must keep dating the outage from its first moment through every status change
  it('keeps the first moment of the outage while the status changes', async () => {
    let up = true
    serveApi(() => (up ? { body: { data: ME, meta: meta() } } : 'network-error'))
    const core = createTestCore()
    await signIn(core, fakeToken(new Date()))
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-01T09:00:30.000Z'))
    const screen = await renderInApp(<ConnectionBanner />, { core })
    await expect.element(screen.getByText(/since 12:00\./)).toBeVisible()

    vi.setSystemTime(new Date('2026-12-01T09:10:30.000Z'))
    up = false
    await core.session.refresh()
    await expect.element(screen.getByText(/since 12:00\./)).toBeVisible()

    vi.setSystemTime(new Date('2026-12-01T09:20:30.000Z'))
    up = true
    await core.session.refresh()
    await expect.element(screen.getByText(/since 12:00\./)).toBeVisible()
    await expect.element(screen.getByRole('button', { name: 'Retry now' })).toBeVisible()
  })

  // scenario: Elapsed and ConnectionBanner / happy path / live shows no banner
  // The browser cannot host the Socket.io server a signed-in core connects to; a core that has not
  // started its realtime client reports no outage
  it('shows nothing while live', async () => {
    const core = createTestCore()
    const screen = await renderInApp(<ConnectionBanner />, { core })
    expect(screen.container.textContent).toBe('')
    expect(screen.getByRole('button', { name: 'Retry now' }).query()).toBeNull()
  })
})
